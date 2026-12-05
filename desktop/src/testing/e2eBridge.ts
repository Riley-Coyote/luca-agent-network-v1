import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { agentInboxFixtureCommand } from "./agentInboxFixture";
import {
  createHarnessDashboardFixture,
  harnessDashboardFixtureCommand,
} from "./harnessDashboardFixture";
import { decode } from "nostr-tools/nip19";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { parse as yamlParse } from "yaml";

import { relayClient } from "@/shared/api/relayClient";
import type {
  HermesRuntimeSelectionV1,
  RuntimeTargetOptionV1,
} from "@/shared/api/tauriOperatorForge";
import type { ConnectionState } from "@/shared/api/relayClientShared";
import type {
  NativeResidentDiscoveryOutcome,
  RelayEvent,
  RuntimeBinding,
} from "@/shared/api/types";
import { getMarkdownParseCount } from "@/shared/ui/markdown/nodeCache";
import { syncAgentTurnsFromEvents } from "@/features/agents/activeAgentTurnsStore";
import { recordTimeoutFromRejection } from "@/features/moderation/lib/timeoutStore";
import {
  injectObserverEventsForE2E,
  syncAgentObserverEvents,
} from "@/features/agents/observerRelayStore";
import {
  CUSTOM_EMOJI_SET_D_TAG,
  KIND_EMOJI_SET,
} from "@/shared/api/customEmoji";
import {
  KIND_AGENT_OBSERVER_FRAME,
  KIND_CHANNEL_THREAD_SUMMARY,
  KIND_CHANNEL_WINDOW_BOUNDS,
  KIND_DM_VISIBILITY,
  KIND_EVENT_REMINDER,
  KIND_GIT_ISSUE,
  KIND_GIT_PATCH,
  KIND_GIT_PR_UPDATE,
  KIND_GIT_PULL_REQUEST,
  KIND_GIT_STATUS_CLOSED,
  KIND_GIT_STATUS_DRAFT,
  KIND_GIT_STATUS_MERGED,
  KIND_GIT_STATUS_OPEN,
  KIND_HUDDLE_STARTED,
  KIND_LUCA_EXCHANGE,
  KIND_MEMBER_ADDED_NOTIFICATION,
  KIND_MEMBER_REMOVED_NOTIFICATION,
  KIND_REPO_ANNOUNCEMENT,
  KIND_REPO_STATE,
  KIND_STREAM_MESSAGE_EDIT,
  KIND_SYSTEM_MESSAGE,
  KIND_TEXT_NOTE,
  KIND_USER_STATUS,
  EXCHANGE_BUCKET_CEILING,
  EXCHANGE_TAG,
} from "@/shared/constants/kinds";
import type {
  RawAcpAuthMethodsResult,
  RawConnectAcpRuntimeResult,
} from "@/shared/api/tauriAgentAuth";
import type {
  RawAcpRuntimeCatalogEntry,
  RawInstallRuntimeResult,
} from "@/shared/api/tauri";
import type {
  LucaMcpRegistryV1,
  SaveLucaMcpConnectionInputV1,
} from "@/shared/api/tauriMcp";
import { RESIDENT_DOCUMENT_CONFLICT_PREFIX } from "@/shared/api/tauriResidentDocuments";
import type {
  ResidentDocumentContent,
  ResidentDocumentEntry,
  ResidentDocumentKind,
  ResidentDocumentTarget,
  ResidentDocumentWriteReceipt,
  ResidentDocumentWriter,
  ResidentDocumentsInspector,
  ResidentExtraFileEntry,
} from "@/shared/api/tauriResidentDocuments";
import { normalizePubkey } from "@/shared/lib/pubkey";
import type { ActivityTrace } from "@/features/messages/activity/activityTraceTypes";

type TestIdentity = {
  privateKey: string;
  pubkey: string;
  username: string;
};

type MockCommandAvailability = {
  available?: boolean;
  command?: string;
  resolvedPath?: string | null;
};

type MockManagedAgentSeed = {
  pubkey: string;
  name: string;
  avatarUrl?: string | null;
  personaId?: string | null;
  status?: RawManagedAgent["status"];
  channelNames?: string[];
  channelIds?: string[];
  backend?: RawManagedAgent["backend"];
  lastError?: string | null;
  lastErrorCode?: number | null;
  needsRestart?: boolean;
  autoRestartOnConfigChange?: boolean;
  respondTo?: RawManagedAgent["respond_to"];
  respondToAllowlist?: string[];
  agentCommand?: string;
  model?: string | null;
  provider?: string | null;
  nativeRuntimeBinding?: RuntimeBinding | null;
  /** Still being brought up after Luca created it from a conversation. */
  waking?: boolean;
};

type MockRelayAgentSeed = {
  pubkey: string;
  name: string;
  agentType?: string;
  capabilities?: string[];
  respondTo?: RawRelayAgent["respond_to"];
  respondToAllowlist?: string[];
  channelNames?: string[];
  channelIds?: string[];
  status?: PresenceStatus;
};

type MockPersonaSeed = {
  id?: string;
  displayName: string;
  avatarUrl?: string | null;
  systemPrompt: string;
  isActive?: boolean;
  sourceTeam?: string | null;
  envVars?: Record<string, string>;
  runtime?: string | null;
  model?: string | null;
  provider?: string | null;
  namePool?: string[];
};

type MockTeamSeed = {
  id?: string;
  name: string;
  description?: string | null;
  personaIds: string[];
};

type MockCapabilitySkillSeed = {
  skillId: string;
  name: string;
  description: string;
  sourceLabels: string[];
  runtimeIds: string[];
  content: string;
};

type MockSearchProfileSeed = {
  pubkey: string;
  displayName: string | null;
  avatarUrl?: string | null;
  nip05Handle?: string | null;
  about?: string | null;
  ownerPubkey?: string | null;
  isAgent?: boolean;
};

/** One seeded kind-30178 head. Only `members` is required. */
type MockExchangeSeed = {
  exchangeId?: string;
  owner?: string;
  members: string[];
  /** Channel the exchange lives in; `channelName` resolves one by name. */
  conversationId?: string;
  channelName?: string;
  rootEventId?: string;
  parentExchangeId?: string | null;
  depth?: number;
  bucket?: number;
  state?: "open" | "closed";
  /** Unix seconds. Defaults to 30 minutes after the page loads. */
  deadline?: number;
  openedBy?: string;
  /** Turns already spoken before this page loaded. Defaults to 0. */
  spent?: number;
  /** Pin the phase instead of deriving it. Cleared by Stop/Go. */
  phase?: "open" | "paused" | "closed" | "expired";
};

/** One runtime task (WP-14): the projection the desktop lists, placed in a
 *  room by id or by name. */
type MockRuntimeTaskSeed = {
  taskId: string;
  conversationId?: string;
  channelName?: string;
  residentPubkey: string;
  runtimeFamily: "codex" | "claude_code";
  summary: string;
  state:
    | "queued"
    | "active"
    | "stopping"
    | "awaiting_native"
    | "succeeded"
    | "stopped"
    | "failed"
    | "interrupted";
  startedAt: string;
  updatedAt?: string;
  completedAt?: string | null;
  workingFolder?: string;
  /** A message handed to another app's open session (WP-76). Without it the
   *  task is Polyphonic's own run, as before. */
  operation?: "new_task" | "continue_session" | "send_message";
  controlOwner?: "polyphonic" | "native_app";
  targetLabel?: string | null;
  providerSessionId?: string | null;
  canRetry?: boolean;
  error?: string | null;
};

/** One open proposal to run Codex or Claude Code (WP-14). */
type MockRuntimeTaskProposalSeed = {
  proposalId: string;
  conversationId?: string;
  channelName?: string;
  residentPubkey: string;
  runtimeFamily: "codex" | "claude_code";
  summary: string;
  createdAt: string;
  /** `send_message` asks to hand a message to an open session (WP-76): its
   *  approval starts a native hand-off the spec then moves on. */
  operation?: "new_task" | "continue_session" | "send_message";
  sourceId?: string | null;
  sessionId?: string | null;
  targetLabel?: string | null;
  targetWorkingFolder?: string | null;
  /** The id the approved hand-off's task takes. */
  handoffTaskId?: string;
  providerSessionId?: string | null;
};

/** One resident's ask to start a project (WP-44). */
type MockProjectProposalSeed = {
  requestId: string;
  conversationId?: string;
  channelName?: string;
  residentPubkey: string;
  projectName: string;
  purpose: string;
  /** Other residents it asked to bring, after itself. */
  includeResidents?: string[];
  createdAt: string;
};

/** One question a resident asks the owner (WP-14), in the wire shape. */
type MockManagedInputSeed = {
  pendingId: string;
  channelName?: string;
  /** When the desktop raised the card (unix ms), as the host stamps it. */
  askedAtMs?: number;
  request: {
    conversation_id?: string;
    resident_pubkey: string;
    message: string;
    fields: Array<{
      key: string;
      label: string;
      description: string | null;
      kind: "text" | "single" | "multiple";
      options: Array<{
        value: string;
        label: string;
        description: string | null;
      }>;
      required: boolean;
    }>;
  };
};

/** One remembered permission rule, in the wire shape the desktop sends. */
type MockPermissionRuleSeed = {
  protocol?: "luca.permission.rule.v1";
  rule_id: string;
  resident_pubkey: string;
  scope: { scope: "project"; source_id: string } | { scope: "everywhere" };
  matcher:
    | { kind: "command"; token: string; argv_prefix?: string[] }
    | { kind: "path"; write: boolean }
    | { kind: "mcp_tool"; server_family: string; tool: string }
    | { kind: "domain"; host: string };
  effect?: "allow" | "deny";
  display_name: string;
  created_at?: string;
  revoked_at?: string | null;
  last_used_at?: string | null;
  use_count?: number;
};

type E2eConfig = {
  mode?: "mock" | "relay";
  /** Arm the render-error probe so the crash boundary can be exercised. */
  crashProbe?: boolean;
  mock?: {
    /**
     * What `is_first_run` answers. Omitted, the bridge falls back to the
     * init-script global, then to "returning owner". Set it to drive the
     * command fallback without seeding the pre-paint global.
     */
    firstRun?: boolean;
    /** Advertised HEAD for the first mock project without adding that branch. */
    projectHeadBranch?: string;
    acpRuntimesCatalog?: RawAcpRuntimeCatalogEntry[];
    operatorForgeRuntimeOptionsSequence?: RuntimeTargetOptionV1[][];
    operatorForgeSettingsError?: string;
    hermesRuntimeSelection?: HermesRuntimeSelectionV1;
    hermesRuntimeSelectionReadErrors?: (string | null)[];
    hermesRuntimeSelectionChooseResults?: (
      | HermesRuntimeSelectionV1
      | { error: string }
      | null
    )[];
    hermesRuntimeSelectionClearErrors?: (string | null)[];
    /** Catalog returned after a successful mocked install. */
    acpRuntimesCatalogAfterInstall?: RawAcpRuntimeCatalogEntry[];
    /** Catalog responses after install for testing later sign-in completion. */
    acpRuntimesCatalogAfterInstallSequence?: RawAcpRuntimeCatalogEntry[][];
    /** Catalog responses for successive discovery calls. The final response repeats. */
    acpRuntimesCatalogSequence?: RawAcpRuntimeCatalogEntry[][];
    acpRuntimesDelayMs?: number;
    acpAuthMethods?: Record<string, RawAcpAuthMethodsResult>;
    acpAuthMethodsErrors?: Record<string, string>;
    acpAuthMethodsError?: string;
    connectAcpRuntimeResult?: RawConnectAcpRuntimeResult;
    connectAcpRuntimeDelayMs?: number;
    connectAcpRuntimeError?: string;
    activePersonaIds?: string[];
    installAcpRuntimeDelayMs?: number;
    installAcpRuntimeResult?: RawInstallRuntimeResult;
    /** Sequence of results for successive `install_acp_runtime` calls.
     *  Call N returns results[N]; when exhausted the last entry repeats.
     *  Takes precedence over `installAcpRuntimeResult`. */
    installAcpRuntimeResults?: RawInstallRuntimeResult[];
    managedAgentPrereqs?: {
      acp?: MockCommandAvailability;
      mcp?: MockCommandAvailability;
    };
    managedAgents?: MockManagedAgentSeed[];
    /** Native public activity snapshots, retained across mock page reloads. */
    activityTraces?: ActivityTrace[];
    /** Seeded exchange heads — see tests/helpers/bridge.ts:MockExchangeSeed. */
    exchanges?: MockExchangeSeed[];
    /** Runtime tasks across rooms (WP-14); empty when unseeded. */
    runtimeTasks?: MockRuntimeTaskSeed[];
    /** Open runtime-task proposals across rooms (WP-14). */
    runtimeTaskProposals?: MockRuntimeTaskProposalSeed[];
    /** Residents' asks to start a project (WP-44); a finish removes one. */
    projectProposals?: MockProjectProposalSeed[];
    /** Reject successive `finish_project_proposal` calls, then resume. */
    finishProjectProposalErrors?: string[];
    /** Questions residents are asking the owner (WP-14). */
    managedInputs?: MockManagedInputSeed[];
    /** Body-free UX-203A restart outcomes returned for operational presentation. */
    managedOperationalStatuses?: Array<{
      dispatchReceiptId: string;
      status: "interrupted_after_restart";
    }>;
    managedPermissions?: Array<{
      pendingId: string;
      /** When the desktop raised the card (unix ms), as the host stamps it. */
      askedAtMs?: number;
      request: {
        protocol: "luca.managed.permission.v1";
        resident_pubkey: string;
        conversation_id: string;
        session_epoch: number;
        turn_id: string;
        acp_request_id: string;
        title: string;
        tool_call_id?: string | null;
        action_preview?: string | null;
        options: Array<{ option_id: string; name: string; kind: string }>;
      };
      /** Which answers this card may offer. Absent means the fail-closed one. */
      offer?: {
        once: boolean;
        task: boolean;
        always_here: boolean;
        deny: boolean;
        project_label?: string | null;
        note?: string | null;
      } | null;
    }>;
    /** Remembered permission rules seeded into the capability settings store. */
    permissionRules?: MockPermissionRuleSeed[];
    uploadError?: string;
    nativeResidentDiscovery?: NativeResidentDiscoveryOutcome;
    nativeResidentDiscoveryError?: string;
    createManagedAgentErrors?: (string | null)[];
    nativeAgentImportErrors?: (string | null)[];
    nativeAgentImportDelayMs?: number;
    connectedBrainConnectErrors?: (string | null)[];
    connectedBrainConnectDelayMs?: number;
    conversationContextFixture?: "ready" | "multiple" | "missing";
    personas?: MockPersonaSeed[];
    teams?: MockTeamSeed[];
    capabilitySkills?: MockCapabilitySkillSeed[];
    capabilitySkillsError?: string;
    runtimeSessionsDelayMs?: number;
    /** Sequenced failures for `list_connected_runtime_sessions`; null entries succeed. */
    runtimeSessionListErrors?: (string | null)[];
    runtimeSessionContextDelayMs?: number;
    relayAgents?: MockRelayAgentSeed[];
    agentListDelayMs?: number;
    /** Sequenced failures for `list_managed_agents`; null entries succeed. */
    managedAgentListErrors?: (string | null)[];
    agentMemory?: RawAgentMemoryListing | Record<string, RawAgentMemoryListing>;
    /** Seeded agent folders: resident pubkey → file name → content. */
    residentDocuments?: Record<string, Record<string, string>>;
    addChannelMembersDelayMs?: number;
    /** Sequenced add-member failures. A string fails that call; null succeeds. */
    addChannelMembersErrors?: (string | null)[];
    channelMembersReadDelayMs?: number;
    createManagedAgentDelayMs?: number;
    channelsReadError?: string;
    /** Reject successive mock `create_channel` calls, then resume. */
    createChannelErrors?: string[];
    /** Reject successive mock `ensure_starter_channels` calls, then resume. */
    ensureStarterChannelsErrors?: string[];
    /** Reject successive mock `join_channel` calls, then resume. */
    joinChannelErrors?: string[];
    channelsReadDelayMs?: number;
    /** Number of seeded rows in the deep-history fixture. Defaults to 600. */
    deepHistoryMessageCount?: number;
    feedReadError?: string;
    canvasReadError?: string;
    /** Delay (ms) for `apply_workspace` so e2e tests can observe the
     *  community-switch gate. 0/undefined = instant. */
    applyCommunityDelayMs?: number;
    openDmDelayMs?: number;
    /** Reject successive mock `open_dm` calls, then resume. */
    openDmErrors?: string[];
    sendMessageDelayMs?: number;
    /** Close the first channel-window live REQ; its retry is accepted. */
    closeChannelLiveSubscriptionOnce?: boolean;
    /** Reject successive kind-9 sends with these messages, then resume. */
    sendMessageErrors?: string[];
    /** Reject successive `send_channel_message` commands before relay publish. */
    sendChannelMessageErrors?: string[];
    /** Reject successive managed-agent starts, then resume. */
    startManagedAgentErrors?: string[];
    /** Delay (ms) after snapshotting a thread-replies page so E2E tests can
     *  deliver live reply/aux events while an older response is in flight. */
    threadRepliesDelayMs?: number;
    usersBatchDelayMs?: number;
    /** Delay (ms) applied to continuation channel-window requests so e2e
     *  tests can observe the in-flight prepend window. 0/undefined = instant. */
    channelWindowDelayMs?: number;
    /** Hold initial history responses until the test explicitly releases them. */
    holdInitialChannelWindow?: boolean;
    profileReadDelayMs?: number;
    profileReadError?: string;
    profileUpdateError?: string;
    profileUpdateErrors?: string[];
    searchProfiles?: MockSearchProfileSeed[];
    updateAvailable?: boolean;
    updateChannelDelayMs?: number;
    updateDownloadDelayMs?: number;
    restartDelayMs?: number;
    updateVersion?: string;
    /** When false, `is_auto_update_supported` returns false (simulates a
     *  Linux .deb install where Tauri's updater cannot swap the binary).
     *  Defaults to true for all existing tests. */
    autoUpdateSupported?: boolean;
    /** Reject `plugin:opener|open_url` to exercise browser-return fallback UI. */
    openerError?: string;
    /** Delay binding signatures so specs can exercise request supersession. */
    nostrBindSignDelayMs?: number;
    stallWebsocketSends?: boolean;
    userSearchDelayMs?: number;
    // NIP-IA gate inputs — see tests/helpers/bridge.ts:MockBridgeOptions for
    // semantics. These three drive the archive-button gate matrix in
    // tests/e2e/identity-archive.spec.ts; they're plumbed into:
    // - `list_archived_identities` (archivedIdentities)
    // - `resolve_oa_owner` (oaOwnerIsMe)
    // - `resetMockRelayMembers` (relayRole)
    archivedIdentities?: string[];
    // Relay's NIP-11 `self` pubkey (hex) for `get_relay_self`. A DM whose peer
    // equals this is treated as a moderation DM (composer disabled). Absent →
    // fail open (no mod-DM detection), matching the Rust command's contract.
    relaySelf?: string | null;
    oaOwnerIsMe?: boolean;
    /** Whether the mock relay advertises NIP-43 membership support. Defaults to false. */
    relayRequiresMembership?: boolean;
    relayRole?: "owner" | "admin" | "member" | null;
    // Descriptors returned by the mocked `pick_and_upload_media` /
    // `upload_media_bytes` commands. Lets a spec drive the attachment flow
    // (e.g. a generic PDF) without a real upload pipeline. See
    // tests/helpers/bridge.ts:MockBridgeOptions.uploadDescriptors.
    uploadDelayMs?: number;
    /** Delay (ms) applied to `encode_agent_snapshot_for_send` so E2E tests can
     *  observe the "preparing" phase before the upload begins. 0/undefined = instant. */
    encodeDelayMs?: number;
    /** Delay (ms) applied to `get_relay_self` so E2E tests can prove the
     *  fail-closed race: DMs are withheld while classification is unresolved. */
    relaySelfDelayMs?: number;
    /**
     * Sequenced results for `confirm_team_snapshot_import`. String = throw
     * with that message; null = succeed. Call N uses results[N]; last entry
     * repeats when exhausted. Follows the `nsecErrors` precedent.
     */
    teamSnapshotConfirmErrors?: (string | null)[];
    /**
     * When true, `preview_team_snapshot_import` returns a preview with
     * `hasSourceAllowlist: true` so the allowlist section renders in the
     * import dialog.
     */
    teamSnapshotPreviewHasSourceAllowlist?: boolean;
    /**
     * When set to a non-empty string, `fetch_snapshot_bytes` throws with this
     * message — lets specs prove malformed/hash/size-mismatch error paths.
     */
    snapshotFetchError?: string;
    uploadDescriptors?: RawBlobDescriptor[];
    // Seed rows returned by `list_save_subscriptions`. Each entry uses the same
    // snake_case wire shape the Rust backend returns so tests can drive the
    // LocalArchiveSettingsCard without a real SQLite database.
    observerArchiveDefaultEnabled?: boolean;
    /**
     * Delay (ms) applied to `observer_archive_default_enabled` so E2E tests
     * can observe the pending-reconciliation state (toggle disabled, no
     * archive-manager `list_save_subscriptions` call) before the policy
     * resolves. 0/undefined = instant.
     */
    observerArchiveDefaultEnabledDelayMs?: number;
    /**
     * When set, `observer_archive_default_enabled` throws with this message
     * instead of resolving — drives the fail-closed `.catch()` path in
     * `useObserverArchiveReconciliation` / `LocalArchiveSettingsCard`.
     */
    observerArchiveDefaultEnabledError?: string;
    agentMetricArchiveDefaultEnabled?: boolean;
    saveSubscriptions?: Array<{
      scope_type: string;
      scope_value: string;
      kinds: string; // JSON-encoded integer array, e.g. "[9,40002]"
    }>;
    // Event IDs that `get_event` should report as definitively not found.
    // Causes `useDraftRootStatus` to classify as `deleted`.
    deletedEventIds?: string[];
    // Pending community deep links (buzz://join / buzz://connect / buzz://add-community) seeded into
    // the mocked Rust-side queue. Mirrors the real queue's semantics:
    // `take_pending_community_deep_link` peeks the head and
    // `acknowledge_pending_community_deep_link` removes by id. Drives the
    // pending-invite gate and deep-link drain path in tests.
    pendingCommunityDeepLinks?: Array<{
      id: string;
      kind: "connect" | "join" | "add-community";
      relayUrl: string;
      code?: string | null;
      name?: string | null;
    }>;
    // When true, `get_identity` returns `lost: true` until `persist_current_identity`
    // or `import_identity` is called. Drives the identity-lost recovery UX in tests.
    identityLost?: boolean;
    // When true, `get_identity` returns `locked: true` until `import_identity` is
    // called. Drives the keyring-locked screen in tests.
    identityLocked?: boolean;
    /**
     * Global agent config returned by `get_global_agent_config`. Defaults to
     * an empty config (no provider, model, or env vars) if not specified.
     * Pass a config with a provider to test Inherit-from-global behavior.
     */
    globalAgentConfig?: {
      env_vars: Record<string, string>;
      provider: string | null;
      model: string | null;
      preferred_runtime?: string | null;
    };
    /** Baked build env returned by the display and key-name Tauri commands. */
    bakedBuildEnv?: Array<{
      key: string;
      masked: boolean;
      value: string;
    }>;
    /** Delay (ms) applied to `get_baked_build_env` so specs can observe
     *  initial render gating around build defaults. 0/undefined = instant. */
    bakedBuildEnvDelayMs?: number;
    /** Delay (ms) applied to `set_global_agent_config` so tests can observe
     *  autosave behaviour while a request is in flight. 0/undefined = instant.
     *  Alias of `globalConfigSaveDelayMs` (kept for onboarding specs). */
    setGlobalAgentConfigDelayMs?: number;
    /**
     * When set, `get_nsec` throws with this message instead of returning the
     * mock nsec string. Use `nsecErrors` for sequenced failure/success.
     */
    nsecError?: string;
    /**
     * Sequenced results for `get_nsec`. Each element is either a string
     * (error message) or null (success — returns the default mock nsec).
     * Call N uses results[N]; when exhausted the last entry repeats.
     */
    nsecErrors?: (string | null)[];
    /**
     * The `restarted_count` returned by `set_global_agent_config`. Defaults to
     * 0 (no agents restarted). Set to a positive integer to drive the
     * "Saved. Restarted N agent(s)." status text in AgentDefaultsSettingsCard.
     */
    globalConfigRestartedCount?: number;
    /**
     * The `failed_restart_count` returned by `set_global_agent_config`. Defaults
     * to 0. Set to a positive integer to drive the "M failed to restart — check
     * the Agents tab." status text in AgentDefaultsSettingsCard.
     */
    globalConfigFailedRestartCount?: number;
    /**
     * Milliseconds to delay the mocked `set_global_agent_config` response.
     * Defaults to 0 (resolve immediately). Use to hold a save in flight so a
     * spec can interleave edits and exercise the mid-save race handling.
     */
    globalConfigSaveDelayMs?: number;
  };
  relayHttpUrl?: string;
  relayWsUrl?: string;
  identity?: TestIdentity;
};

type RawBlobDescriptor = {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
  dim?: string;
  blurhash?: string;
  thumb?: string;
  duration?: number;
  image?: string;
  filename?: string;
};

type RawRelayMember = {
  pubkey: string;
  role: "owner" | "admin" | "member";
  added_by: string | null;
  created_at: string;
};

type RawProfile = {
  pubkey: string;
  display_name: string | null;
  /** Kind-0 `name` field, kept separate from `display_name` so mention
   * resolution can match either alias. */
  name?: string | null;
  avatar_url: string | null;
  about: string | null;
  nip05_handle: string | null;
  owner_pubkey: string | null;
  is_agent?: boolean;
  /** Mirrors the Rust `has_profile_event` flag: true when a real kind:0 event
   * backed this profile, false for the synthesized empty fallback. */
  has_profile_event: boolean;
};

type RawUserProfileSummary = {
  display_name: string | null;
  name?: string | null;
  avatar_url: string | null;
  nip05_handle: string | null;
  owner_pubkey: string | null;
  is_agent?: boolean;
};

type RawUsersBatchResponse = {
  profiles: Record<string, RawUserProfileSummary>;
  missing: string[];
};

type RawUserSearchResult = {
  pubkey: string;
  display_name: string | null;
  avatar_url: string | null;
  nip05_handle: string | null;
  owner_pubkey: string | null;
  is_agent?: boolean;
};

type RawSearchUsersResponse = {
  users: RawUserSearchResult[];
  next_cursor?: string | null;
};

type PresenceStatus = "online" | "away" | "offline";

type RawPresenceLookup = Record<string, PresenceStatus>;

type RawChannel = {
  id: string;
  name: string;
  channel_type: "stream" | "forum" | "dm";
  visibility: "open" | "private";
  description: string;
  topic: string | null;
  purpose: string | null;
  member_count: number;
  member_pubkeys: string[];
  last_message_at: string | null;
  archived_at: string | null;
  participants: string[];
  participant_pubkeys: string[];
  ttl_seconds: number | null;
  ttl_deadline: string | null;
};

type RawChannelWithMembership = RawChannel & {
  is_member: boolean;
};

type RawChannelDetail = RawChannel & {
  created_by: string;
  created_at: string;
  updated_at: string;
  topic_set_by: string | null;
  topic_set_at: string | null;
  purpose_set_by: string | null;
  purpose_set_at: string | null;
  topic_required: boolean;
  max_members: number | null;
  nip29_group_id: string | null;
};

type RawChannelMember = {
  pubkey: string;
  role: "owner" | "admin" | "member" | "guest" | "bot";
  is_agent?: boolean;
  joined_at: string;
  display_name: string | null;
};

type RawChannelMembersResponse = {
  members: RawChannelMember[];
  next_cursor: string | null;
};

type RawAddChannelMembersResponse = {
  added: string[];
  errors: Array<{
    pubkey: string;
    error: string;
  }>;
};

type MockChannel = Omit<RawChannelDetail, "member_pubkeys"> & {
  members: RawChannelMember[];
};

type RawFeedItem = {
  id: string;
  kind: number;
  pubkey: string;
  content: string;
  created_at: number;
  channel_id: string | null;
  channel_name: string;
  // Mirrors native FeedItemInfo.channel_type (Option<String>): the Tauri
  // backend always emits the key, as `null` when unknown.
  channel_type?: string | null;
  tags: string[][];
  category: "mention" | "needs_action" | "activity" | "agent_activity";
};

type RawHomeFeedResponse = {
  feed: {
    mentions: RawFeedItem[];
    needs_action: RawFeedItem[];
    activity: RawFeedItem[];
    agent_activity: RawFeedItem[];
  };
  meta: {
    since: number;
    total: number;
    generated_at: number;
  };
};

type RawOwnerNativeInboxPresentationItem = {
  source_event_id: string;
  kind: number;
  author_pubkey: string;
  content: string;
  created_at: number;
  channel_id: string;
  channel_name: string;
  channel_type: "direct" | "room";
  structural_tags: string[][];
  categories: Array<"direct" | "agents">;
};

type RawOwnerNativeInboxResponse = {
  projection: {
    protocol: "luca.inbox.projection.v1";
    projection_id: string;
    owner_pubkey: string;
    viewer_pubkey: string;
    category: "all";
    generated_at: string;
    items: Array<Record<string, unknown>>;
    has_more: false;
  };
  presentation_items: RawOwnerNativeInboxPresentationItem[];
  sources: Array<{
    source:
      | "conversation_membership"
      | "direct_messages"
      | "managed_agent_messages"
      | "read_state";
    availability: "ready" | "empty" | "degraded" | "unavailable";
    diagnostic_code?: string;
  }>;
};

type RawThreadSummary = {
  reply_count: number;
  descendant_count: number;
  last_reply_at: number | null;
  participants: string[];
};

type RawForumPost = {
  event_id: string;
  pubkey: string;
  content: string;
  kind: number;
  created_at: number;
  channel_id: string;
  tags: string[][];
  thread_summary: RawThreadSummary | null;
  reactions: unknown;
};

type RawForumPostsResponse = {
  messages: RawForumPost[];
  next_cursor: number | null;
};

type RawForumReply = {
  event_id: string;
  pubkey: string;
  content: string;
  kind: number;
  created_at: number;
  channel_id: string;
  tags: string[][];
  parent_event_id: string | null;
  root_event_id: string | null;
  depth: number;
  broadcast: boolean;
  reactions: unknown;
};

type RawForumThreadResponse = {
  root: RawForumPost;
  replies: RawForumReply[];
  total_replies: number;
  next_cursor: string | null;
};

type RawUserNote = {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  tags: string[][];
};

type RawUserNotesCursor = {
  before: number;
  before_id: string;
};

type RawUserNotesResponse = {
  notes: RawUserNote[];
  next_cursor: RawUserNotesCursor | null;
};

type RawSearchHit = {
  event_id: string;
  content: string;
  kind: number;
  pubkey: string;
  channel_id: string | null;
  channel_name: string | null;
  created_at: number;
  score: number;
};

type RawSearchResponse = {
  hits: RawSearchHit[];
  found: number;
};

type RawSendChannelMessageResponse = {
  event_id: string;
  parent_event_id: string | null;
  root_event_id: string | null;
  depth: number;
  created_at: number;
};

type RawRelayAgent = {
  pubkey: string;
  name: string;
  agent_type: string;
  channels: string[];
  channel_ids: string[];
  capabilities: string[];
  status: PresenceStatus;
  respond_to?: "owner-only" | "allowlist" | "anyone";
  respond_to_allowlist?: string[];
};

type RawManagedAgent = {
  pubkey: string;
  name: string;
  persona_id: string | null;
  relay_url: string;
  acp_command: string;
  agent_command: string;
  agent_args: string[];
  mcp_command: string;
  turn_timeout_seconds: number;
  idle_timeout_seconds: number | null;
  max_turn_duration_seconds: number | null;
  parallelism: number;
  system_prompt: string | null;
  avatar_url: string | null;
  model: string | null;
  provider?: string | null;
  env_vars?: Record<string, string>;
  status: "running" | "stopped" | "deployed" | "not_deployed";
  pid: number | null;
  created_at: string;
  updated_at: string;
  last_started_at: string | null;
  last_stopped_at: string | null;
  last_exit_code: number | null;
  last_error: string | null;
  last_error_code: number | null;
  needs_restart?: boolean;
  /** Still being brought up after Luca created it from a conversation. */
  waking?: boolean;
  log_path: string;
  start_on_app_launch: boolean;
  auto_restart_on_config_change?: boolean;
  backend:
    | { type: "local" }
    | { type: "provider"; id: string; config: Record<string, unknown> };
  backend_agent_id: string | null;
  respond_to: "owner-only" | "allowlist" | "anyone";
  respond_to_allowlist: string[];
  native_runtime_binding?: RuntimeBinding | null;
  /** Agent folder, relative to the app data dir. See `tauriResidentDocuments`. */
  documents_dir?: string | null;
  /** Content hash over the agent folder; changes on any document write. */
  documents_hash?: string | null;
};

type RawCreateManagedAgentResponse = {
  agent: RawManagedAgent;
  private_key_nsec: string;
  profile_sync_error: string | null;
  spawn_error: string | null;
};

type RawManagedAgentLog = {
  content: string;
  log_path: string;
};

type RawEngramEntry = {
  slug: string;
  body: string;
  eventId: string;
  createdAt: number;
  outgoingRefs: string[];
};

type RawAgentMemoryListing = {
  core: RawEngramEntry | null;
  memories: RawEngramEntry[];
  truncated: boolean;
  fetchedAt: number;
};

type RawCommandAvailability = {
  command: string;
  resolved_path: string | null;
  available: boolean;
};

type RawManagedAgentPrereqs = {
  acp: RawCommandAvailability;
  mcp: RawCommandAvailability;
};

type RawPersona = {
  id: string;
  display_name: string;
  avatar_url: string | null;
  system_prompt: string;
  runtime?: string | null;
  model?: string | null;
  provider?: string | null;
  name_pool?: string[];
  is_builtin: boolean;
  is_active: boolean;
  source_team?: string | null;
  env_vars?: Record<string, string>;
  respond_to?: string | null;
  respond_to_allowlist?: string[];
  parallelism?: number | null;
  created_at: string;
  updated_at: string;
};

type RawTeam = {
  id: string;
  name: string;
  description: string | null;
  persona_ids: string[];
  is_builtin: boolean;
  source_dir: string | null;
  is_symlink: boolean;
  symlink_target: string | null;
  version: string | null;
  created_at: string;
  updated_at: string;
};

type MockManagedAgent = RawManagedAgent & {
  private_key_nsec?: string;
  log_lines: string[];
};

type WsHandler = (message: unknown) => void;
const GLOBAL_MOCK_SUBSCRIPTION = "*";

type MockSubscription = {
  channelId: string;
  kinds: number[] | null;
  /** `#p` values from the REQ filters, if any — lets specs assert an
   *  owner-scoped live subscription (e.g. the observer-archive `24200`
   *  reconciliation gate) independently of channel-scoped ones. */
  ownerPubkeys: string[];
};

type MockFilter = {
  "#a"?: string[];
  "#d"?: string[];
  "#e"?: string[];
  "#h"?: string[];
  "#p"?: string[];
  authors?: string[];
  ids?: string[];
  kinds?: number[];
  limit?: number;
  since?: number;
  until?: number;
};

type MockSocket = {
  handler: WsHandler;
  subscriptions: Map<string, MockSubscription>;
};

function createMockRelayMembershipEvent(): RelayEvent {
  return createMockEvent(
    13534,
    "",
    mockRelayMembers.map((member) => ["member", member.pubkey, member.role]),
    "f".repeat(64),
  );
}

/**
 * Per-user custom emoji sets (kind:30030) the mock WS serves for
 * `listCustomEmoji` REQs. The community palette is the client-side UNION of
 * every member's own set (d=`buzz:custom-emoji`). We serve TWO member-authored
 * sets from distinct pubkeys so the e2e exercises the union/collapse path, not
 * a single relay-owned set. `:buzz:` is the stable shortcode exercised by
 * custom-emoji.spec.ts (claimed by BOTH members with different URLs, so the
 * palette must collapse it to one deterministic winner); `:narf:` proves a
 * second member's distinct emoji unions in.
 */
function createMockCustomEmojiSetEvents(): RelayEvent[] {
  return [
    createMockEvent(
      KIND_EMOJI_SET,
      "",
      [
        ["d", CUSTOM_EMOJI_SET_D_TAG],
        ["emoji", "buzz", "https://example.com/e2e/buzz.png"],
        // A relay-hosted emoji whose URL matches rewriteRelayUrl()'s pattern,
        // used by the reaction guard to assert the proxy rewrite fires.
        ["emoji", REACTION_EMOJI_SHORTCODE, REACTION_EMOJI_URL],
      ],
      // The current mock identity owns this set, so the settings card's
      // "My emoji" section is non-empty and removable.
      MOCK_IDENTITY_PUBKEY,
    ),
    createMockEvent(
      KIND_EMOJI_SET,
      "",
      [
        ["d", CUSTOM_EMOJI_SET_D_TAG],
        ["emoji", "narf", "https://example.com/e2e/narf.png"],
        // member B claims :buzz: with a DIFFERENT url — unionCustomEmoji must
        // collapse it to one deterministic winner, never expose two URLs.
        ["emoji", "buzz", "https://example.com/e2e/buzz-b.png"],
      ],
      "b".repeat(64),
    ),
  ];
}

function updateMockRelayMembershipFromAdminEvent(event: RelayEvent): boolean {
  const targetPubkey = event.tags
    .find((tag) => tag[0] === "p")?.[1]
    ?.toLowerCase();
  if (!targetPubkey) return false;

  if (event.kind === 9030) {
    const role = event.tags.find((tag) => tag[0] === "role")?.[1] ?? "member";
    if (role !== "admin" && role !== "member") return false;
    if (mockRelayMembers.some((member) => member.pubkey === targetPubkey)) {
      return true;
    }
    mockRelayMembers.push({
      pubkey: targetPubkey,
      role,
      added_by: event.pubkey,
      created_at: new Date().toISOString(),
    });
    return true;
  }

  if (event.kind === 9031) {
    mockRelayMembers = mockRelayMembers.filter(
      (member) => member.pubkey !== targetPubkey,
    );
    return true;
  }

  if (event.kind === 9032) {
    const role = event.tags.find((tag) => tag[0] === "role")?.[1];
    if (role !== "admin" && role !== "member") return false;
    mockRelayMembers = mockRelayMembers.map((member) =>
      member.pubkey === targetPubkey ? { ...member, role } : member,
    );
    return true;
  }

  return false;
}

declare global {
  interface Window {
    __BUZZ_E2E__?: E2eConfig;
    __BUZZ_E2E_COMMANDS__?: string[];
    __BUZZ_E2E_COMMAND_PAYLOADS__?: Array<{
      command: string;
      payload: unknown;
    }>;
    __BUZZ_E2E_COMMAND_LOG__?: Array<{
      command: string;
      payload: unknown;
    }>;
    /** Every line the webview pushed at `append_ui_log`, in order. */
    __BUZZ_E2E_UI_LOG__?: Array<{
      level: string;
      source: string;
      message: string;
    }>;
    __BUZZ_E2E_WEBVIEW_ZOOM__?: number;
    __BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?: (input: {
      channelName: string;
      kind?: number;
    }) => boolean;
    __BUZZ_E2E_HAS_MOCK_OWNER_KIND_SUBSCRIPTION__?: (input: {
      ownerPubkey: string;
      kind: number;
    }) => boolean;
    __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
      /** Mock channel name; DMs all share the name "DM", so pass
       *  `channelId` to target one of those unambiguously. */
      channelName?: string;
      channelId?: string;
      content: string;
      parentEventId?: string | null;
      pubkey?: string;
      kind?: number;
      mentionPubkeys?: string[];
      extraTags?: string[][];
      createdAt?: number;
      /** 64-hex id required for the event to be a valid reaction target. */
      id?: string;
    }) => RelayEvent;
    /** Add and publish one owner-authored exchange head after startup. */
    __BUZZ_E2E_EMIT_MOCK_EXCHANGE__?: (input: MockExchangeSeed) => string;
    __BUZZ_E2E_EMIT_TAURI_EVENT__?: (event: string, payload: unknown) => void;
    /**
     * How the desktop's model reachability check answers for a Claude-family
     * resident (WP-73): for every one, or only `residentPubkey`. `named: false`
     * answers without the provider's name, as a base address does. Other
     * runtimes answer `unknown`, as the app does.
     */
    __BUZZ_E2E_SET_MODEL_REACHABILITY__?: (
      mode: MockModelReachabilityMode,
      options?: { residentPubkey?: string; named?: boolean },
    ) => void;
    /** Move a seeded runtime task on, as the native host reports it, and
     *  announce the new projection (WP-76). */
    __BUZZ_E2E_UPDATE_RUNTIME_TASK__?: (
      taskId: string,
      patch: Partial<MockRuntimeTaskSeed>,
    ) => void;
    /** Task ids the owner asked to open in their app, in order (WP-76). */
    __BUZZ_E2E_OPENED_RUNTIME_TASKS__?: string[];
    /** A resident asks for a project while the app is open (WP-44). */
    __BUZZ_E2E_PUSH_PROJECT_PROPOSAL__?: (
      seed: MockProjectProposalSeed,
    ) => void;
    /** Raise one question card live, as the host does (WP-82). */
    __BUZZ_E2E_PUSH_MANAGED_INPUT__?: (seed: MockManagedInputSeed) => void;
    /** Take one question card down without an answer: its asking side let it
     *  go (WP-82, R4). */
    __BUZZ_E2E_WITHDRAW_MANAGED_INPUT__?: (pendingId: string) => void;
    /** The owner's answers handed back to residents, in order (WP-44). */
    __BUZZ_E2E_PROJECT_ANSWERS__?: Array<{
      requestId: string;
      answer: unknown;
    }>;
    __BUZZ_E2E_SET_ARTIFACT_PREVIEW_STATUS__?: (
      status: "starting" | "ready" | "unreachable" | "stopped",
    ) => void;
    /** Prepend `count` synthetic older messages to a channel's mock store so
     *  an older-history fetch has something to paginate. Mirrors how the real
     *  relay backfills history. Returns the created events. */
    __BUZZ_E2E_PREPEND_MOCK_HISTORY__?: (input: {
      channelName: string;
      count: number;
      startIndex?: number;
      lineCount?: number;
      createdAtStart?: number;
      emit?: boolean;
    }) => RelayEvent[];
    __BUZZ_E2E_EMIT_MOCK_TYPING__?: (input: {
      channelName: string;
      pubkey?: string;
    }) => RelayEvent;
    __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: (
      command: string,
      payload?: Record<string, unknown>,
    ) => Promise<unknown>;
    /** One-shot public resident-create failures for retry-boundary tests. */
    __BUZZ_E2E_LUCA_RESIDENT_CREATE_ERRORS__?: Array<{
      message: string;
      persistence: "notPersisted" | "unknown";
    }>;
    /**
     * Create the next resident the way Luca's in-conversation consent path
     * does: the record exists and the process is still being started, so the
     * rail must say "Waking…" rather than showing it as idle.
     */
    __BUZZ_E2E_LUCA_RESIDENT_WAKES_AFTER_CREATE__?: boolean;
    /** Finish that bring-up: the resident is running and no longer waking. */
    __BUZZ_E2E_SETTLE_RESIDENT_WAKE__?: (input: {
      pubkey: string;
      error?: string;
    }) => void;
    __BUZZ_E2E_PUSH_MOCK_FEED_ITEM__?: (item: RawFeedItem) => RawFeedItem;
    /** Replace an existing feed item by id (or push if not found) and fire the updated event. */
    __BUZZ_E2E_REPLACE_MOCK_FEED_ITEM__?: (
      oldId: string,
      item: RawFeedItem,
    ) => RawFeedItem;
    __BUZZ_E2E_SIGNED_EVENTS__?: Array<{
      content: string;
      createdAt?: number;
      kind: number;
      tags: string[][];
    }>;
    /** Project event kinds rejected once, in order, to exercise retry flows. */
    __BUZZ_E2E_REJECT_PROJECT_EVENT_KINDS__?: number[];
    /** Structured merge error returned by the mock native merge command. */
    __BUZZ_E2E_PROJECT_MERGE_ERROR__?: {
      code: string;
      message: string;
      recovery: {
        action: "open_terminal";
        sourceBranch: string;
        targetBranch: string;
      } | null;
    };
    /** Overrides the first mock repository owner for delegated-owner tests. */
    __BUZZ_E2E_PROJECT_OWNER_OVERRIDE__?: string;
    /** Project history kinds rejected with CLOSED for aggregate-query tests. */
    __BUZZ_E2E_REJECT_PROJECT_QUERY_KINDS__?: number[];
    /** Captured aggregate project-history filters for request-count assertions. */
    __BUZZ_E2E_PROJECT_QUERY_FILTERS__?: MockFilter[];
    __BUZZ_E2E_PROJECT_REPO_SYNC_STATUS__?: {
      local_path: string | null;
      local_branch: string | null;
      local_branches: string[];
      local_head: string | null;
      local_short_head: string | null;
      remote_branch: string | null;
      remote_head: string | null;
      remote_short_head: string | null;
      merge_base: string | null;
      ahead_count: number;
      behind_count: number;
      has_uncommitted_changes: boolean;
      has_untracked_files: boolean;
      can_push: boolean;
      push_block_reason: string | null;
      can_pull: boolean;
      pull_block_reason: string | null;
    };
    __BUZZ_E2E_SET_RELAY_CONNECTION_STATE__?: (state: ConnectionState) => void;
    __BUZZ_E2E_GET_RELAY_CONNECTION_STATE__?: () => ConnectionState;
    __BUZZ_E2E_SET_STALL_WEBSOCKET_SENDS__?: (stall: boolean) => void;
    __BUZZ_E2E_SET_OPERATIONAL_STATUSES__?: (
      statuses: Array<{
        dispatchReceiptId: string;
        status: "interrupted_after_restart";
      }>,
    ) => void;
    __BUZZ_E2E_SET_MANAGED_PERMISSIONS__?: (
      permissions: NonNullable<
        NonNullable<E2eConfig["mock"]>["managedPermissions"]
      >,
    ) => void;
    __BUZZ_E2E_SET_UPLOAD_ERROR__?: (message: string | null) => void;
    __BUZZ_E2E_DISCONNECT_MOCK_WEBSOCKETS__?: () => number;
    __BUZZ_E2E_SET_MESH__?: (mesh: {
      admitted?: boolean;
      models?: Array<{ id: string; name: string | null }>;
      denyReason?: string;
    }) => void;
    __BUZZ_E2E_SEED_ACTIVE_TURNS__?: (input: {
      agentPubkey: string;
      channelId: string;
      turnId: string;
      kind?: "turn_started" | "turn_completed" | "acp_read" | "acp_write";
      /** Raw JSON-RPC body, for driving ACP activity phases (session/update
       *  with agent_thought_chunk / tool_call / agent_message_chunk). Without
       *  this there is no way to test the live-reply indicator, because the
       *  observer→turn bridge only syncs registered agents. */
      payload?: unknown;
    }) => void;
    __BUZZ_E2E_SEED_OBSERVER_EVENTS__?: (input: {
      agentPubkey: string;
      events: Array<{
        seq: number;
        timestamp: string;
        kind: string;
        agentIndex: number | null;
        channelId: string | null;
        sessionId: string | null;
        turnId: string | null;
        payload: unknown;
      }>;
    }) => void;
    __BUZZ_E2E_EMIT_MOCK_READ_STATE__?: (input: {
      clientId: string;
      contexts: Record<string, number>;
      createdAt: number;
      slotId: string;
    }) => unknown;
    __BUZZ_E2E_SEED_MOCK_REMINDERS__?: (reminders: RelayEvent[]) => void;
    __BUZZ_E2E_QUERY_CLIENT__?: {
      invalidateQueries: (filters: { queryKey: readonly unknown[] }) => unknown;
    };
    __BUZZ_E2E_MD_PARSE_COUNT__?: () => number;
    /**
     * Activate the community timeout store as if a send was rejected with a
     * timeout message. Lets E2E tests prove the timeout gate fires before encode.
     * Call after page load. Pass expiresAtMs (epoch ms) or 0 for unknown expiry.
     */
    __BUZZ_E2E_ACTIVATE_TIMEOUT__?: (expiresAtMs: number) => void;
    /**
     * Invalidate the channels React Query cache so E2E tests can trigger a
     * re-fetch after calling archive_channel / update_channel via
     * __BUZZ_E2E_INVOKE_MOCK_COMMAND__. Call after the mutation to make the
     * updated channel state visible to subscribers.
     */
    __BUZZ_E2E_INVALIDATE_CHANNELS__?: () => Promise<void>;
    /**
     * Directly mutate a mock channel's properties without going through a
     * command handler.  Use for E2E regressions that need to change
     * channel_type or remove isMember in a single synchronous step, then
     * follow up with __BUZZ_E2E_INVALIDATE_CHANNELS__ to flush the cache.
     *
     * Only the listed fields are writeable; omitted fields are left unchanged.
     */
    __BUZZ_E2E_MUTATE_CHANNEL__?: (opts: {
      channelId: string;
      channelType?: "stream" | "forum" | "dm";
      removeMemberPubkey?: string;
    }) => void;
    /**
     * When set to an event ID string, `get_event` calls for that specific ID
     * are held in a queue and not resolved until `__BUZZ_E2E_RELEASE_GET_EVENT__()`
     * is called.  Calls for any other event ID proceed normally.  Used by the
     * cold-recovery race test to prove mid-flight feedItems updates do not
     * cancel the in-flight promise for the cold anchor specifically.
     * Set to undefined/null to disable deferral.
     */
    __BUZZ_E2E_DEFER_GET_EVENT__?: string | null;
    /** Flush all deferred `get_event` calls for the target ID.  Each queued
     *  request is resolved (or rejected) immediately.  Returns the number of
     *  requests released. */
    __BUZZ_E2E_RELEASE_GET_EVENT__?: () => number;
    /** Initial channel-window reads currently held at the mock command boundary. */
    __BUZZ_E2E_INITIAL_CHANNEL_WINDOWS_PENDING__?: string[];
    __BUZZ_E2E_RELEASE_INITIAL_CHANNEL_WINDOWS__?: () => number;
    /** Count of `get_event` invocations for the current defer-target ID since
     *  the last time `__BUZZ_E2E_DEFER_GET_EVENT__` was set. */
    __BUZZ_E2E_GET_EVENT_CALL_COUNT__?: number;
  }
}

const DEFAULT_RELAY_HTTP_URL = "http://localhost:3000";
const DEFAULT_RELAY_WS_URL = "ws://localhost:3000";

// NIP event kinds the mock reaction handlers emit.
const KIND_REACTION = 7; // NIP-25 reaction
const KIND_DELETION = 5; // NIP-09 deletion
const KIND_NIP29_DELETION = 9005;
const CHANNEL_WINDOW_AUX_KINDS = new Set([
  KIND_REACTION,
  KIND_DELETION,
  KIND_NIP29_DELETION,
  KIND_STREAM_MESSAGE_EDIT,
]);
const CHANNEL_WINDOW_AUX_DELETION_KINDS = new Set([
  KIND_DELETION,
  KIND_NIP29_DELETION,
]);

// Fake media-proxy port the mock answers for `get_media_proxy_port`, so
// `rewriteRelayUrl()` produces a real `http://127.0.0.1:<port>/media/...` src
// in e2e (instead of the `buzz-media://` fallback). The reaction guard
// asserts against this exact port.
const MOCK_MEDIA_PROXY_PORT = 54321;

type MockArtifact = {
  id: string;
  title: string;
  kind: string;
  media_type: string;
  language: string | null;
  current_version: number;
  current_version_id: string | null;
  size_bytes: number | null;
  created_at: string;
  updated_at: string;
  pinned: boolean;
  deleted_at: string | null;
  availability: string;
  summary: string;
  provenance: Record<string, unknown>;
  source_binding: Record<string, unknown> | null;
  versions: Array<Record<string, unknown>>;
  preview: Record<string, unknown>;
  active_preview_session_id?: string | null;
};

const mockArtifactHtml = `<!doctype html><html><head><title>The threshold</title><style>*{box-sizing:border-box}body{margin:0;background:#eeede8;color:#15171a;font-family:system-ui}main{min-height:100vh;display:grid;grid-template-rows:auto 1fr auto;padding:34px 42px}header,footer{display:flex;justify-content:space-between;border-bottom:1px solid #15171a33;padding-bottom:16px;font:10px monospace;letter-spacing:.16em;text-transform:uppercase}.hero{display:grid;grid-template-columns:1.3fr .7fr;gap:8vw;align-items:end}.index{font:10px monospace;letter-spacing:.16em;text-transform:uppercase;color:#3d5a80}h1{margin:18px 0;font:300 clamp(54px,8vw,104px)/.86 Georgia,serif;letter-spacing:-.065em}.copy{border-top:1px solid #15171a44;padding-top:18px;font-size:1.125rem;line-height:1.5}footer{border:0;border-top:1px solid #15171a33;padding-top:16px}</style></head><body><main><header><span>Polyphonic · study 03</span><span>Canvas</span></header><section class="hero"><div><div class="index">A place for work that keeps becoming</div><h1>The threshold is not a screen.</h1></div><p class="copy">It is the point where a conversation becomes something you can hold, revise, and return to.</p></section><footer><span>One continuous record</span><span>August 21, 2026</span></footer></main></body></html>`;
const mockArtifactMarkdown = `# Conversation model\n\nSix words hold the house together:\n\n- **resident** — a stable identity\n- **DM** — one persistent conversation\n- **room** — work with one or many residents\n- **artifact** — durable work made visible\n\nThe interface should make those relationships legible without turning them into ceremony.`;

let mockArtifacts: MockArtifact[] = [
  {
    id: "threshold-study",
    title: "threshold-study.html",
    kind: "html",
    media_type: "text/html",
    language: "html",
    current_version: 3,
    current_version_id: "threshold-v3",
    size_bytes: 8421,
    created_at: "2026-08-20T20:51:00Z",
    updated_at: "2026-08-21T02:42:00Z",
    pinned: true,
    deleted_at: null,
    availability: "ready",
    summary:
      "A responsive study for the threshold between conversation and durable work.",
    provenance: {
      conversation_id: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
      resident_pubkey:
        "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
      turn_id: "turn-threshold",
      dispatch_receipt_id: "dispatch-threshold",
      final_message_id: "mock-general-alice",
    },
    source_binding: null,
    versions: [3, 2, 1].map((version) => ({
      id: `threshold-v${version}`,
      number: version,
      created_at: `2026-08-21T0${version}:42:00Z`,
      note:
        version === 3
          ? "Tightened the thesis and lower measure."
          : "Earlier complete direction.",
      size_bytes: 8421 - (3 - version) * 420,
      size_label: `${(8.4 - (3 - version) * 0.4).toFixed(1)} KB`,
      media_type: "text/html",
      content_hash: `sha256:threshold-${version}`,
    })),
    preview: {
      capability: "html",
      media_type: "text/html",
      text: mockArtifactHtml,
    },
    active_preview_session_id: null,
  },
  {
    id: "conversation-model",
    title: "conversation-model.md",
    kind: "markdown",
    media_type: "text/markdown",
    language: "markdown",
    current_version: 2,
    current_version_id: "conversation-v2",
    size_bytes: 1240,
    created_at: "2026-08-19T19:14:00Z",
    updated_at: "2026-08-20T23:10:00Z",
    pinned: false,
    deleted_at: null,
    availability: "ready",
    summary: "The durable vocabulary for residents, rooms, and created work.",
    provenance: {
      conversation_id: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
      resident_pubkey:
        "554cef57437abac34522ac2c9f0490d685b72c80478cf9f7ed6f9570ee8624ea",
      turn_id: "turn-model",
    },
    source_binding: null,
    versions: [
      {
        id: "conversation-v2",
        number: 2,
        created_at: "2026-08-20T23:10:00Z",
        note: "Clarified artifact language.",
        size_bytes: 1240,
        size_label: "1.2 KB",
      },
    ],
    preview: {
      capability: "markdown",
      media_type: "text/markdown",
      text: mockArtifactMarkdown,
    },
    active_preview_session_id: null,
  },
  {
    id: "local-app",
    title: "resident-field",
    kind: "app",
    media_type: "application/x-luca-app",
    language: null,
    current_version: 1,
    current_version_id: null,
    size_bytes: null,
    created_at: "2026-08-21T03:02:00Z",
    updated_at: "2026-08-21T03:14:00Z",
    pinned: false,
    deleted_at: null,
    availability: "ready",
    summary:
      "A source-bound local application with an attached development preview.",
    provenance: {
      conversation_id: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
      resident_pubkey:
        "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
      turn_id: "turn-app",
    },
    source_binding: {
      kind: "directory",
      relative_path: "apps/resident-field",
      availability: "available",
    },
    versions: [],
    preview: { capability: "app", media_type: "application/x-luca-app" },
    active_preview_session_id: "preview-local-app",
  },
];

let mockPreviewSessionStatus: "starting" | "ready" | "unreachable" | "stopped" =
  "ready";

function mockArtifactVersionView(
  artifact: MockArtifact,
  value: Record<string, unknown>,
) {
  const number = Number(value.number ?? value.version ?? 1);
  return {
    id: `${artifact.id}:v${number}`,
    artifactId: artifact.id,
    number,
    parentVersion: number > 1 ? number - 1 : null,
    contentHash: String(
      value.content_hash ??
        value.contentHash ??
        `sha256:${artifact.id}-${number}`,
    ),
    mediaType: String(
      value.media_type ?? value.mediaType ?? artifact.media_type,
    ),
    sizeBytes: Number(
      value.size_bytes ?? value.sizeBytes ?? artifact.size_bytes ?? 0,
    ),
    source: String(value.source ?? "inline"),
    createdByPubkey: String(
      artifact.provenance.resident_pubkey ?? ALICE_PUBKEY,
    ),
    conversationId: String(artifact.provenance.conversation_id ?? ""),
    turnId: String(artifact.provenance.turn_id ?? ""),
    createdAt: String(
      value.created_at ?? value.createdAt ?? artifact.updated_at,
    ),
    note: String(value.note ?? "Saved version"),
  };
}

function mockArtifactView(artifact: MockArtifact) {
  const source = artifact.source_binding;
  const isLiveApp =
    artifact.kind === "app" && mockPreviewSessionStatus !== "stopped";
  return {
    id: artifact.id,
    title: artifact.title,
    kind: artifact.kind,
    mediaType: artifact.media_type,
    language: artifact.language,
    currentVersion: artifact.current_version,
    currentVersionId: `${artifact.id}:v${artifact.current_version}`,
    sizeBytes: artifact.size_bytes,
    createdAt: artifact.created_at,
    updatedAt: artifact.updated_at,
    pinned: artifact.pinned,
    deletedAt: artifact.deleted_at,
    availability: artifact.availability,
    receiptState: "linked",
    summary: artifact.summary,
    provenance: {
      residentPubkey: artifact.provenance.resident_pubkey ?? null,
      conversationId: artifact.provenance.conversation_id ?? null,
      projectId: null,
      turnId: artifact.provenance.turn_id ?? null,
      dispatchReceiptId: artifact.provenance.dispatch_receipt_id ?? null,
      finalMessageId: artifact.provenance.final_message_id ?? null,
    },
    sourceBinding: source
      ? {
          kind: source.kind,
          relativePath: source.relative_path,
          availability: source.availability,
        }
      : null,
    activePreviewSessionId: isLiveApp ? "preview-local-app" : null,
    lastPreview:
      artifact.kind === "app"
        ? {
            origin: "http://127.0.0.1",
            port: 4182,
            attachedAt: "2026-08-21T03:14:00Z",
          }
        : null,
  };
}

function mockPreviewSession() {
  return {
    id: "preview-local-app",
    artifactId: "local-app",
    displayUrl: "http://127.0.0.1:4182",
    proxyUrl: "about:blank",
    status: mockPreviewSessionStatus,
    conversationId: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
    residentPubkey: ALICE_PUBKEY,
    turnId: "turn-app",
    attachedAt: "2026-08-21T03:14:00Z",
    checkedAt: new Date().toISOString(),
  };
}

// A relay-hosted custom emoji used by the reaction guard. Its URL matches
// `rewriteRelayUrl()`'s `/media/{64-hex}.{ext}` pattern on the relay origin, so
// reacting with it exercises the proxy rewrite (unlike the `:buzz:` fixture,
// whose external example.com URL passes through unchanged).
const REACTION_EMOJI_SHORTCODE = "react";
const REACTION_EMOJI_SHA = "c".repeat(64);
const REACTION_EMOJI_URL = `${DEFAULT_RELAY_HTTP_URL}/media/${REACTION_EMOJI_SHA}.png`;

// A reaction-target message seeded into `general` with a real 64-hex event id.
// The reaction guard reacts to THIS message: getReactionTargetId() only accepts
// a 64-hex `e` tag, and the other mock seeds (and user-sent messages) use short
// non-hex ids, so they can't be reaction targets. Content is distinctive so the
// test locates its row without relying on seed ordering.
const REACTION_TARGET_EVENT_ID = "d".repeat(64);
const REACTION_TARGET_CONTENT = "React to me with a custom emoji";
// System-message reaction target id (kind:40099 join event). Distinct 64-hex
// id so it is a valid reaction target and never collides with the regular
// REACTION_TARGET_EVENT_ID.
const SYSTEM_REACTION_TARGET_EVENT_ID = "e".repeat(64);
const E2E_IDENTITY_OVERRIDE_STORAGE_KEY = "buzz:e2e-identity-override.v1";
const DEFAULT_MOCK_IDENTITY = {
  pubkey: "deadbeef".repeat(8),
  display_name: "npub1mock...",
};
const DEFAULT_REAL_IDENTITY = {
  privateKey:
    "3dbaebadb5dfd777ff25149ee230d907a15a9e1294b40b830661e65bb42f6c03",
  pubkey: "e5ebc6cdb579be112e336cc319b5989b4bb6af11786ea90dbe52b5f08d741b34",
  username: "tyler",
} satisfies TestIdentity;

const ALICE_PUBKEY =
  "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f";
const BOB_PUBKEY =
  "bb22a5299220cad76ffd46190ccbeede8ab5dc260faa28b6e5a2cb31b9aff260";
const CHARLIE_PUBKEY =
  "554cef57437abac34522ac2c9f0490d685b72c80478cf9f7ed6f9570ee8624ea";
const OUTSIDER_PUBKEY =
  "df8e91b86fda13a9a67896df77232f7bdab2ba9c3e165378e1ba3d24c13a328e";
const PROFILE_ONLY_AGENT_PUBKEY =
  "8f83d6b7f3d74f7d933ae3a54dd8c6cc85c7f98e531c16e5a827b953441a8d67";
// A relay-classified bot agent whose declared NIP-OA owner is the mock viewer,
// but which is NOT locally managed. This is the fixture that exercises the
// sidebar's owner-gate path (`viewerIsOwner`), distinct from the local-managed
// path that `mira` (profile-only) and managed-agent fixtures cover.
const OWNED_RELAY_AGENT_PUBKEY =
  "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00";
const MOCK_IDENTITY_PUBKEY = DEFAULT_MOCK_IDENTITY.pubkey;
const STARTER_GENERAL_CHANNEL_ID = "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50";
const STARTER_WELCOME_CHANNEL_ID = "5f0b1b3c-2a37-5366-9b8c-31a4b21d8e77";
const STARTER_GENERAL_CHANNEL_NAME = "general";
const STARTER_WELCOME_CHANNEL_NAME = "welcome-everyone";

// Tracks whether `persist_current_identity` or `import_identity` has cleared
// the lost flag set by `mock.identityLost`. Reset to false on each fresh page
// load (module re-evaluation), so tests start in a clean state.
let mockIdentityLostCleared = false;
/** The desktop's model reachability check (WP-73); a spec sets it. */
type MockModelReachabilityMode =
  | "reachable"
  | "unreachable"
  | "unknown"
  | "hang"
  | "throw";
type MockModelReachabilityAnswer = {
  mode: MockModelReachabilityMode;
  named: boolean;
};
let mockModelReachability: MockModelReachabilityAnswer = {
  mode: "unknown",
  named: true,
};
const mockModelReachabilityByResident = new Map<
  string,
  MockModelReachabilityAnswer
>();
// Same pattern for `mock.identityLocked`.
let mockIdentityLockedCleared = false;

// ── get_event defer/release seam ────────────────────────────────────────────
// When `window.__BUZZ_E2E_DEFER_GET_EVENT__` is set to a target event ID,
// `handleGetEvent` holds calls for that ID in this queue.  All other event IDs
// continue to resolve immediately.
// `window.__BUZZ_E2E_RELEASE_GET_EVENT__()` flushes the queue and returns the
// count of released requests, giving the race test a deterministic way to prove
// that a mid-flight feedItems update does NOT cancel the in-flight promise for
// the specific cold anchor under test.
type DeferredGetEvent = {
  resolve: (value: string) => void;
  reject: (reason: unknown) => void;
  run: () => Promise<string>;
};
let deferredGetEventQueue: DeferredGetEvent[] = [];
let holdInitialChannelWindow = false;
let deferredInitialChannelWindows: Array<() => void> = [];

const mockDisplayNames = new Map<string, string>([
  [MOCK_IDENTITY_PUBKEY, DEFAULT_MOCK_IDENTITY.display_name],
  [ALICE_PUBKEY, "alice"],
  [BOB_PUBKEY, "bob"],
  [CHARLIE_PUBKEY, "charlie"],
  [PROFILE_ONLY_AGENT_PUBKEY, "mira"],
  [OWNED_RELAY_AGENT_PUBKEY, "nadia"],
  [OUTSIDER_PUBKEY, "outsider"],
  [DEFAULT_REAL_IDENTITY.pubkey, DEFAULT_REAL_IDENTITY.username],
]);
const mockAgentPubkeys = new Set([
  ALICE_PUBKEY,
  CHARLIE_PUBKEY,
  PROFILE_ONLY_AGENT_PUBKEY,
  OWNED_RELAY_AGENT_PUBKEY,
]);
// Kind-0 `name` aliases, distinct from the display name, for exercising the
// alias-tolerant mention resolution path (e.g. a message that says "@bobby"
// while bob's display name is "bob").
const mockKind0Names = new Map<string, string>([[BOB_PUBKEY, "bobby"]]);

function isoMinutesAgo(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function cloneMembers(members: RawChannelMember[]): RawChannelMember[] {
  return members.map((member) => ({ ...member }));
}

function toRawChannel(
  channel: MockChannel,
  config?: E2eConfig,
): RawChannelWithMembership {
  const currentPubkey = getMockMemberPubkey(config).toLowerCase();

  return {
    id: channel.id,
    name: channel.name,
    channel_type: channel.channel_type,
    visibility: channel.visibility,
    description: channel.description,
    topic: channel.topic,
    purpose: channel.purpose,
    member_count: channel.member_count,
    member_pubkeys: channel.members.map((member) => member.pubkey),
    last_message_at: channel.last_message_at,
    archived_at: channel.archived_at,
    participants: [...channel.participants],
    participant_pubkeys: [...channel.participant_pubkeys],
    ttl_seconds: channel.ttl_seconds ?? null,
    ttl_deadline: channel.ttl_deadline ?? null,
    is_member: channel.members.some(
      (member) => member.pubkey.toLowerCase() === currentPubkey,
    ),
  };
}

function toRawChannelDetail(
  channel: MockChannel,
  config?: E2eConfig,
): RawChannelDetail {
  return {
    ...toRawChannel(channel, config),
    created_by: channel.created_by,
    created_at: channel.created_at,
    updated_at: channel.updated_at,
    topic_set_by: channel.topic_set_by,
    topic_set_at: channel.topic_set_at,
    purpose_set_by: channel.purpose_set_by,
    purpose_set_at: channel.purpose_set_at,
    topic_required: channel.topic_required,
    max_members: channel.max_members,
    nip29_group_id: channel.nip29_group_id,
  };
}

function createMockMember(
  pubkey: string,
  role: RawChannelMember["role"],
  joinedMinutesAgo: number,
): RawChannelMember {
  return {
    pubkey,
    role,
    is_agent: role === "bot" || mockAgentPubkeys.has(pubkey),
    joined_at: isoMinutesAgo(joinedMinutesAgo),
    display_name: mockDisplayNames.get(pubkey) ?? null,
  };
}

function createMockChannel(
  seed: Omit<
    MockChannel,
    | "created_at"
    | "member_count"
    | "members"
    | "updated_at"
    | "participant_pubkeys"
    | "participants"
    | "ttl_seconds"
    | "ttl_deadline"
  > & {
    created_minutes_ago: number;
    members: RawChannelMember[];
    participant_pubkeys?: string[];
    participants?: string[];
    ttl_seconds?: number | null;
    ttl_deadline?: string | null;
    updated_minutes_ago?: number;
  },
): MockChannel {
  return {
    ...seed,
    created_at: isoMinutesAgo(seed.created_minutes_ago),
    member_count: seed.members.length,
    members: cloneMembers(seed.members),
    participant_pubkeys: [...(seed.participant_pubkeys ?? [])],
    participants: [...(seed.participants ?? [])],
    ttl_seconds: seed.ttl_seconds ?? null,
    ttl_deadline: seed.ttl_deadline ?? null,
    updated_at: isoMinutesAgo(
      seed.updated_minutes_ago ?? seed.created_minutes_ago,
    ),
  };
}

function syncMockChannel(channel: MockChannel) {
  channel.member_count = channel.members.length;

  if (channel.channel_type !== "dm") {
    return;
  }

  channel.participant_pubkeys = channel.members.map((member) => member.pubkey);
  channel.participants = channel.members.map(
    (member) => member.display_name ?? member.pubkey.slice(0, 8),
  );
}

function touchMockChannel(channel: MockChannel) {
  channel.updated_at = new Date().toISOString();
}

function normalizeParticipantPubkeys(pubkeys: string[]) {
  return [...new Set(pubkeys.map((pubkey) => pubkey.toLowerCase()))].sort();
}

function findMockDmByParticipantPubkeys(pubkeys: string[]) {
  const normalizedPubkeys = normalizeParticipantPubkeys(pubkeys);

  return (
    mockChannels.find((channel) => {
      if (channel.channel_type !== "dm") {
        return false;
      }

      const channelPubkeys = normalizeParticipantPubkeys(
        channel.participant_pubkeys,
      );

      return (
        channelPubkeys.length === normalizedPubkeys.length &&
        channelPubkeys.every(
          (pubkey, index) => pubkey === normalizedPubkeys[index],
        )
      );
    }) ?? null
  );
}

function getMockIdentity() {
  return {
    pubkey: MOCK_IDENTITY_PUBKEY,
    displayName: DEFAULT_MOCK_IDENTITY.display_name,
  };
}

function cloneProfile(profile: RawProfile): RawProfile {
  return { ...profile };
}

function cloneRelayAgent(agent: RawRelayAgent): RawRelayAgent {
  return {
    ...agent,
    channels: [...agent.channels],
    channel_ids: [...agent.channel_ids],
    capabilities: [...agent.capabilities],
  };
}

function cloneManagedAgent(agent: MockManagedAgent): RawManagedAgent {
  return {
    pubkey: agent.pubkey,
    name: agent.name,
    persona_id: agent.persona_id,
    relay_url: agent.relay_url,
    acp_command: agent.acp_command,
    agent_command: agent.agent_command,
    agent_args: [...agent.agent_args],
    mcp_command: agent.mcp_command,
    turn_timeout_seconds: agent.turn_timeout_seconds,
    idle_timeout_seconds: agent.idle_timeout_seconds ?? null,
    max_turn_duration_seconds: agent.max_turn_duration_seconds ?? null,
    parallelism: agent.parallelism,
    system_prompt: agent.system_prompt,
    avatar_url: agent.avatar_url ?? null,
    model: agent.model,
    provider: agent.provider ?? null,
    env_vars: { ...(agent.env_vars ?? {}) },
    status: agent.status,
    pid: agent.pid,
    created_at: agent.created_at,
    updated_at: agent.updated_at,
    last_started_at: agent.last_started_at,
    last_stopped_at: agent.last_stopped_at,
    last_exit_code: agent.last_exit_code,
    last_error: agent.last_error,
    last_error_code: agent.last_error_code,
    needs_restart: agent.needs_restart ?? false,
    waking: (agent.waking ?? false) && agent.status !== "running",
    log_path: agent.log_path,
    start_on_app_launch: agent.start_on_app_launch,
    auto_restart_on_config_change: agent.auto_restart_on_config_change ?? true,
    backend: agent.backend ?? { type: "local" as const },
    backend_agent_id: agent.backend_agent_id ?? null,
    native_runtime_binding: agent.native_runtime_binding ?? null,
    respond_to: agent.respond_to ?? "owner-only",
    respond_to_allowlist: agent.respond_to_allowlist
      ? [...agent.respond_to_allowlist]
      : [],
    // Derived from the live folder so a document write is reflected on the
    // next `list_managed_agents` without touching the stored mock record.
    documents_dir: residentDocumentsDir(agent.pubkey),
    documents_hash: residentDocumentsFolderHash(agent.pubkey),
  };
}

function cloneEngramEntry(entry: RawEngramEntry): RawEngramEntry {
  return {
    ...entry,
    outgoingRefs: [...entry.outgoingRefs],
  };
}

function cloneAgentMemoryListing(
  listing: RawAgentMemoryListing,
): RawAgentMemoryListing {
  return {
    core: listing.core ? cloneEngramEntry(listing.core) : null,
    memories: listing.memories.map(cloneEngramEntry),
    truncated: listing.truncated,
    fetchedAt: listing.fetchedAt,
  };
}

function resetMockRelayMembers(config: E2eConfig | undefined) {
  const pubkey = getMockMemberPubkey(config);
  // Drive the active identity's role from `mock.relayRole` so the e2e harness
  // can exercise the NIP-IA admin gate (owner/admin → true, member/null →
  // false). Default stays `owner` to preserve existing test behavior.
  const role = config?.mock?.relayRole;
  const activeRoleMember =
    role === null
      ? null
      : {
          pubkey,
          role: role ?? "owner",
          added_by: null,
          created_at: isoMinutesAgo(120),
        };
  mockRelayMembers = [
    ...(activeRoleMember ? [activeRoleMember] : []),
    {
      pubkey: ALICE_PUBKEY,
      role: "admin",
      added_by: pubkey,
      created_at: isoMinutesAgo(90),
    },
    {
      pubkey: BOB_PUBKEY,
      role: "member",
      added_by: pubkey,
      created_at: isoMinutesAgo(60),
    },
  ];
}

function buildMockConfigSurface(pubkey: string): {
  runtimeId: string | null;
  runtimeLabel: string | null;
  isPreSpawn: boolean;
  normalized: Record<string, unknown>;
  advanced: unknown[];
  extensions: unknown[];
  sources: Record<string, unknown>;
} {
  // Goose running — mixed origins, override on model
  const gooseSurface = {
    runtimeId: "goose",
    runtimeLabel: "Goose",
    isPreSpawn: false,
    normalized: {
      model: {
        value: "gpt-4o",
        origin: "buzzExplicit",
        overriddenValue: "gpt-4o-mini",
        overriddenOrigin: "configFile",
        isRequired: false,
        writeVia: { type: "readOnly" },
      },
      provider: {
        value: "openai",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.provider",
        },
      },
      mode: {
        value: "auto",
        origin: "envVar",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "respawnWithEnvVar", envKey: "GOOSE_MODE" },
      },
      thinkingEffort: {
        value: "medium",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.thinkingEffort",
        },
      },
      maxOutputTokens: null,
      contextLimit: null,
      systemPrompt: null,
    },
    advanced: [
      {
        key: "active_provider",
        label: "active_provider",
        value: "openai",
        origin: "configFile",
        schemaType: { type: "string" },
        writeVia: { type: "readOnly" },
      },
    ],
    extensions: [
      { name: "developer", kind: "stdio", enabled: true },
      { name: "web_search", kind: "stdio", enabled: true },
      { name: "memory", kind: "stdio", enabled: false },
    ],
    sources: {
      acpNative: "available",
      acpConfigOptions: "available",
      envVars: "available",
      configFile: "available",
      configFilePath: "~/.config/goose/config.yaml",
      mcpConfigFilePath: "~/.config/goose/config.yaml",
    },
  };

  // Claude Code — mostly ACP-sourced
  const claudeSurface = {
    runtimeId: "claude-code",
    runtimeLabel: "Claude Code",
    isPreSpawn: false,
    normalized: {
      model: {
        value: "claude-sonnet-4-20250514",
        origin: "acpConfigOption",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "acpSetConfigOption", configId: "model" },
      },
      provider: {
        value: "anthropic",
        origin: "acpConfigOption",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "acpSetConfigOption", configId: "provider" },
      },
      mode: {
        value: "code",
        origin: "acpConfigOption",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "acpSetConfigOption", configId: "mode" },
      },
      thinkingEffort: {
        value: "high",
        origin: "acpConfigOption",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "acpSetConfigOption", configId: "thinkingEffort" },
      },
      maxOutputTokens: {
        value: "16384",
        origin: "acpConfigOption",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "acpSetConfigOption", configId: "maxOutputTokens" },
      },
      contextLimit: null,
      systemPrompt: null,
    },
    advanced: [],
    extensions: [
      { name: "filesystem", kind: "mcp", enabled: true },
      { name: "github", kind: "mcp", enabled: true },
    ],
    sources: {
      acpNative: "available",
      acpConfigOptions: "available",
      envVars: "notApplicable",
      configFile: "available",
      configFilePath: "~/.claude/settings.json",
      mcpConfigFilePath: "~/.claude.json",
    },
  };

  // Pre-spawn — model from config file, ACP fields pending
  const preSpawnSurface = {
    runtimeId: "goose",
    runtimeLabel: "Goose",
    isPreSpawn: true,
    normalized: {
      model: {
        value: "gpt-4o-mini",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "gooseNativeConfigWrite", configKey: "goose.model" },
      },
      provider: {
        value: "openai",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.provider",
        },
      },
      mode: {
        value: null,
        origin: "acpNativeRead",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "readOnly" },
      },
      thinkingEffort: {
        value: null,
        origin: "acpNativeRead",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "readOnly" },
      },
      maxOutputTokens: null,
      contextLimit: null,
      systemPrompt: null,
    },
    advanced: [],
    extensions: [{ name: "developer", kind: "stdio", enabled: true }],
    sources: {
      acpNative: "pending",
      acpConfigOptions: "pending",
      envVars: "available",
      configFile: "available",
      configFilePath: "~/.config/goose/config.yaml",
      mcpConfigFilePath: "~/.config/goose/config.yaml",
    },
  };

  // Codex — dual-axis mode
  const codexSurface = {
    runtimeId: "codex",
    runtimeLabel: "Codex",
    isPreSpawn: false,
    normalized: {
      model: {
        value: "codex-mini",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "gooseNativeConfigWrite", configKey: "goose.model" },
      },
      provider: {
        value: "openai",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.provider",
        },
      },
      mode: {
        value: "suggest / auto-edit",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "gooseNativeConfigWrite", configKey: "goose.mode" },
      },
      thinkingEffort: null,
      maxOutputTokens: null,
      contextLimit: null,
      systemPrompt: null,
    },
    advanced: [
      {
        key: "approval_policy",
        label: "Approval Policy",
        value: "unless-allow-listed",
        origin: "configFile",
        schemaType: {
          type: "enum",
          options: ["suggest", "auto-edit", "full-auto", "unless-allow-listed"],
        },
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.approval_policy",
        },
      },
      {
        key: "sandbox_mode",
        label: "Sandbox Mode",
        value: "container",
        origin: "envVar",
        schemaType: {
          type: "enum",
          options: ["container", "host", "none"],
        },
        writeVia: { type: "respawnWithEnvVar", envKey: "GOOSE_SANDBOX_MODE" },
      },
    ],
    extensions: [
      { name: "filesystem", kind: "mcp", enabled: true },
      { name: "github", kind: "mcp", enabled: true },
    ],
    sources: {
      acpNative: "notApplicable",
      acpConfigOptions: "notApplicable",
      envVars: "available",
      configFile: "available",
      configFilePath: "~/.codex/config.toml",
      mcpConfigFilePath: "~/.codex/config.toml",
    },
  };

  // Live runtime override — a persona-linked agent whose session model was
  // switched at runtime. The live model rides over the persona baseline as a
  // secondary value WITHOUT strikethrough (the headline runtimeOverride render).
  const runtimeOverrideSurface = {
    runtimeId: "goose",
    runtimeLabel: "Goose",
    isPreSpawn: false,
    normalized: {
      model: {
        value: "claude-opus-4-20250514",
        origin: "runtimeOverride",
        overriddenValue: "gpt-4o",
        overriddenOrigin: "personaDefault",
        isRequired: false,
        writeVia: { type: "acpSetSessionModel" },
      },
      provider: {
        value: "anthropic",
        origin: "acpConfigOption",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "acpSetConfigOption", configId: "provider" },
      },
      mode: {
        value: "auto",
        origin: "envVar",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "respawnWithEnvVar", envKey: "GOOSE_MODE" },
      },
      thinkingEffort: {
        value: "high",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.thinkingEffort",
        },
      },
      maxOutputTokens: null,
      contextLimit: null,
      systemPrompt: null,
    },
    advanced: [],
    extensions: [{ name: "web_search", kind: "stdio", enabled: true }],
    sources: {
      acpNative: "available",
      acpConfigOptions: "available",
      envVars: "available",
      configFile: "available",
      configFilePath: "~/.config/goose/config.yaml",
      mcpConfigFilePath: "~/.config/goose/config.yaml",
    },
  };

  // Mixed-provenance showcase — top-level rows carry different origins so the
  // panel witnesses distinct provenance labels in one frame: "Set in Buzz",
  // "Inherited from template", "From config file (...)" and
  // "From environment variable (...)".
  const multiOriginSurface = {
    runtimeId: "goose",
    runtimeLabel: "Goose",
    isPreSpawn: false,
    normalized: {
      model: {
        value: "gpt-4o",
        origin: "buzzExplicit",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "readOnly" },
      },
      provider: {
        value: "openai",
        origin: "personaDefault",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "readOnly" },
      },
      mode: {
        value: "auto",
        origin: "envVar",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: { type: "respawnWithEnvVar", envKey: "GOOSE_MODE" },
      },
      thinkingEffort: {
        value: "medium",
        origin: "configFile",
        overriddenValue: null,
        overriddenOrigin: null,
        isRequired: false,
        writeVia: {
          type: "gooseNativeConfigWrite",
          configKey: "goose.thinkingEffort",
        },
      },
      maxOutputTokens: null,
      contextLimit: null,
      systemPrompt: null,
    },
    advanced: [],
    extensions: [],
    sources: {
      acpNative: "available",
      acpConfigOptions: "available",
      envVars: "available",
      configFile: "available",
      configFilePath: "~/.config/goose/config.yaml",
      mcpConfigFilePath: "~/.config/goose/config.yaml",
    },
  };

  const buzzAgentSurface = {
    ...gooseSurface,
    runtimeId: "buzz-agent",
    runtimeLabel: "Buzz Agent",
    advanced: [],
    extensions: [],
    sources: {
      ...gooseSurface.sources,
      configFilePath: null,
      mcpConfigFilePath: null,
    },
  };

  // Map well-known test pubkeys to specific fixtures.
  // Synthetic agents are intentionally not TEST_IDENTITIES.
  const PUBKEY_MULTI_ORIGIN =
    "abc1230000000000000000000000000000000000000000000000000000000def";
  const PUBKEY_BUZZ_AGENT =
    "b0220000000000000000000000000000000000000000000000000000000000a9";

  switch (pubkey) {
    case ALICE_PUBKEY:
      return claudeSurface;
    case BOB_PUBKEY:
      return preSpawnSurface;
    case CHARLIE_PUBKEY:
      return codexSurface;
    case OUTSIDER_PUBKEY:
      return runtimeOverrideSurface;
    case PUBKEY_MULTI_ORIGIN:
      return multiOriginSurface;
    case PUBKEY_BUZZ_AGENT:
      return buzzAgentSurface;
    default:
      return gooseSurface;
  }
}

function buildSeededManagedAgent(seed: MockManagedAgentSeed): MockManagedAgent {
  const now = new Date().toISOString();
  const status = seed.status ?? "stopped";

  return {
    pubkey: seed.pubkey,
    name: seed.name,
    persona_id: seed.personaId ?? null,
    relay_url: DEFAULT_RELAY_WS_URL,
    acp_command: "buzz-acp",
    agent_command: seed.agentCommand ?? "codex",
    agent_args: ["acp"],
    mcp_command: "",
    turn_timeout_seconds: 320,
    idle_timeout_seconds: null,
    max_turn_duration_seconds: null,
    parallelism: 1,
    system_prompt: null,
    avatar_url: seed.avatarUrl ?? null,
    model: seed.model ?? null,
    provider: seed.provider ?? null,
    env_vars: {},
    status,
    pid: status === "running" ? 42000 + mockManagedAgents.length : null,
    created_at: now,
    updated_at: now,
    last_started_at: status === "running" ? now : null,
    last_stopped_at: status === "stopped" ? now : null,
    last_exit_code: null,
    last_error: seed.lastError ?? null,
    last_error_code: seed.lastErrorCode ?? null,
    needs_restart: seed.needsRestart ?? false,
    waking: seed.waking ?? false,
    log_path: `/tmp/mock-agent-${seed.pubkey}.log`,
    start_on_app_launch: true,
    auto_restart_on_config_change: seed.autoRestartOnConfigChange ?? true,
    backend: seed.backend ?? { type: "local" },
    backend_agent_id: null,
    respond_to: seed.respondTo ?? "owner-only",
    respond_to_allowlist: seed.respondToAllowlist ?? [],
    native_runtime_binding: seed.nativeRuntimeBinding ?? null,
    private_key_nsec: `nsec1mock${seed.pubkey.slice(0, 20)}`,
    log_lines: [
      `buzz-acp starting: relay=${DEFAULT_RELAY_WS_URL} agent_pubkey=${seed.pubkey} parallelism=1`,
      "profile created; harness not started",
    ],
  };
}

function resetMockRelayAgents(config?: E2eConfig) {
  mockRelayAgents = defaultMockRelayAgents.map((agent) => ({
    ...agent,
    channels: [...agent.channels],
    channel_ids: [...agent.channel_ids],
    capabilities: [...agent.capabilities],
    respond_to_allowlist: [...(agent.respond_to_allowlist ?? [])],
  }));

  for (const seed of config?.mock?.relayAgents ?? []) {
    const channels = mockChannels.filter((channel) => {
      return (
        seed.channelIds?.includes(channel.id) ||
        seed.channelNames?.includes(channel.name)
      );
    });
    mockRelayAgents.push({
      pubkey: seed.pubkey,
      name: seed.name,
      agent_type: seed.agentType ?? "goose",
      channels: channels.map((channel) => channel.name),
      channel_ids: channels.map((channel) => channel.id),
      capabilities: seed.capabilities ?? ["messages", "channels", "mcp"],
      status: seed.status ?? "online",
      respond_to: seed.respondTo ?? "owner-only",
      respond_to_allowlist: seed.respondToAllowlist ?? [],
    });
  }
}

function resetMockManagedAgents(config?: E2eConfig) {
  mockManagedAgents = [];

  for (const seed of config?.mock?.managedAgents ?? []) {
    mockManagedAgents.push(buildSeededManagedAgent(seed));
    applyMockDisplayName(seed.pubkey, seed.name);
    mockAgentPubkeys.add(seed.pubkey);
    mockProfiles.set(seed.pubkey, {
      pubkey: seed.pubkey,
      display_name: seed.name,
      avatar_url: null,
      about: null,
      nip05_handle: null,
      owner_pubkey: MOCK_IDENTITY_PUBKEY,
      is_agent: true,
      has_profile_event: true,
    });
    for (const channel of mockChannels) {
      const isSeedChannel =
        seed.channelIds?.includes(channel.id) ||
        seed.channelNames?.includes(channel.name);
      if (
        !isSeedChannel ||
        channel.members.some((member) => member.pubkey === seed.pubkey)
      ) {
        continue;
      }

      channel.members.push({
        pubkey: seed.pubkey,
        role: "bot",
        is_agent: true,
        joined_at: new Date().toISOString(),
        display_name: seed.name,
      });
      syncMockChannel(channel);
      touchMockChannel(channel);
    }
  }

  syncMockRelayAgentsFromManagedAgents();
}

// ── Resident documents (the agent folder) ──────────────────────────────────
// An in-memory stand-in for `src-tauri/src/commands/resident_documents.rs`:
// one folder per resident, a content hash the optimistic write check compares
// against, and the needs-restart + `agents-data-changed` side effects the real
// backend produces after a write. Wire contract:
// `@/shared/api/tauriResidentDocuments` — keep the three in step.

/** Slot order is the assembly order the inspector reports. */
const RESIDENT_DOCUMENT_SLOTS: ReadonlyArray<{
  kind: ResidentDocumentKind;
  fileName: string;
  writer: ResidentDocumentWriter;
}> = [
  { kind: "soul", fileName: "soul.md", writer: "owner" },
  { kind: "convictions", fileName: "convictions.md", writer: "owner" },
  { kind: "selfModel", fileName: "self-model.md", writer: "agent" },
  { kind: "userModel", fileName: "user-model.md", writer: "agent" },
  { kind: "lessons", fileName: "lessons.md", writer: "agent" },
  { kind: "instructions", fileName: "instructions.md", writer: "owner" },
];

const RESIDENT_DOCUMENT_SLOT_FILE_NAMES = new Set(
  RESIDENT_DOCUMENT_SLOTS.map((slot) => slot.fileName),
);

/**
 * A native resident's documents are the runtime's own files. Mirrors
 * `resident_documents::native::NativeLayout::file_for` — kinds a runtime has
 * no file for are absent, and the file names are the runtime's.
 */
function nativeDocumentLayout(residentPubkey: string): {
  runtime: string;
  dir: string;
  slots: ReadonlyArray<{
    kind: ResidentDocumentKind;
    fileName: string;
    writer: ResidentDocumentWriter;
  }>;
} | null {
  const agent = mockManagedAgents.find(
    (candidate) =>
      candidate.pubkey.toLowerCase() === residentPubkey.toLowerCase(),
  );
  const binding = agent?.native_runtime_binding;
  if (!binding) return null;
  if (binding.kind === "hermes") {
    return {
      runtime: "Hermes",
      dir: binding.hermesHome,
      slots: [
        { kind: "soul", fileName: "SOUL.md", writer: "owner" },
        { kind: "selfModel", fileName: "IDENTITY.md", writer: "agent" },
        { kind: "userModel", fileName: "memories/USER.md", writer: "agent" },
      ],
    };
  }
  return {
    runtime: "OpenClaw",
    dir:
      binding.defaultWorkspace ??
      `${binding.stateDirectory ?? "~/.openclaw"}/workspace-${binding.agentId}`,
    slots: [
      { kind: "soul", fileName: "SOUL.md", writer: "owner" },
      { kind: "selfModel", fileName: "IDENTITY.md", writer: "agent" },
      { kind: "userModel", fileName: "USER.md", writer: "agent" },
      { kind: "instructions", fileName: "AGENTS.md", writer: "owner" },
    ],
  };
}

/** Fixed unix-seconds base so seeded mtimes are stable across runs. */
const RESIDENT_DOCUMENT_EPOCH_SECONDS = 1_760_000_000;

type MockResidentDocumentFile = { content: string; modifiedAt: number };

/** Resident pubkey (lowercase) → file name → file. Absent = empty folder. */
let mockResidentDocuments = new Map<
  string,
  Map<string, MockResidentDocumentFile>
>();

/** Bumped once per write so every save gets a later, deterministic mtime. */
let mockResidentDocumentClock = RESIDENT_DOCUMENT_EPOCH_SECONDS;

const residentDocumentEncoder = new TextEncoder();

function resetMockResidentDocuments(config?: E2eConfig) {
  mockResidentDocuments = new Map();
  mockResidentDocumentClock = RESIDENT_DOCUMENT_EPOCH_SECONDS;

  for (const [pubkey, files] of Object.entries(
    config?.mock?.residentDocuments ?? {},
  )) {
    const folder = new Map<string, MockResidentDocumentFile>();
    for (const [fileName, content] of Object.entries(files)) {
      folder.set(fileName, {
        content,
        modifiedAt: RESIDENT_DOCUMENT_EPOCH_SECONDS,
      });
    }
    mockResidentDocuments.set(pubkey.toLowerCase(), folder);
  }
}

/** Read-only view. A resident with nothing written yet has an empty folder. */
function residentDocumentFolder(
  residentPubkey: string,
): Map<string, MockResidentDocumentFile> {
  return mockResidentDocuments.get(residentPubkey.toLowerCase()) ?? new Map();
}

function ensureResidentDocumentFolder(
  residentPubkey: string,
): Map<string, MockResidentDocumentFile> {
  const key = residentPubkey.toLowerCase();
  let folder = mockResidentDocuments.get(key);
  if (!folder) {
    folder = new Map();
    mockResidentDocuments.set(key, folder);
  }
  return folder;
}

/** djb2 — deterministic and short; only ever compared against itself. */
function residentDocumentHash(content: string): string {
  let hash = 5381;
  for (let index = 0; index < content.length; index += 1) {
    hash = ((hash << 5) + hash + content.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function residentDocumentBytes(content: string): number {
  return residentDocumentEncoder.encode(content).length;
}

function residentDocumentsDir(residentPubkey: string): string {
  return `residents/${residentPubkey}`;
}

function residentDocumentsFolderHash(residentPubkey: string): string {
  const payload = [...residentDocumentFolder(residentPubkey).entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([fileName, file]) => `${fileName} ${file.content}`)
    .join("");
  return residentDocumentHash(payload);
}

function residentDocumentFileName(
  residentPubkey: string,
  target: ResidentDocumentTarget,
): string {
  if ("kind" in target) {
    const native = nativeDocumentLayout(residentPubkey);
    const slots = native ? native.slots : RESIDENT_DOCUMENT_SLOTS;
    const slot = slots.find((it) => it.kind === target.kind);
    if (!slot) {
      throw new Error(
        native
          ? `${native.runtime} has no ${String(target.kind)} document`
          : `mock resident documents: unknown kind ${String(target.kind)}`,
      );
    }
    return slot.fileName;
  }

  const relPath = target.relPath ?? "";
  if (!relPath || relPath.startsWith("/") || relPath.includes("..")) {
    throw new Error(
      `mock resident documents: invalid relative path ${relPath || "(empty)"}`,
    );
  }
  return relPath;
}

function buildResidentDocumentsInspector(
  residentPubkey: string,
): ResidentDocumentsInspector {
  const folder = residentDocumentFolder(residentPubkey);
  const native = nativeDocumentLayout(residentPubkey);
  const slots = native ? native.slots : RESIDENT_DOCUMENT_SLOTS;
  const slotFileNames = native
    ? new Set(native.slots.map((slot) => slot.fileName))
    : RESIDENT_DOCUMENT_SLOT_FILE_NAMES;

  const documents: ResidentDocumentEntry[] = slots.map((slot) => {
    const file = folder.get(slot.fileName);
    return {
      kind: slot.kind,
      fileName: slot.fileName,
      writer: slot.writer,
      exists: file !== undefined,
      bytes: file ? residentDocumentBytes(file.content) : 0,
      modifiedAt: file?.modifiedAt ?? null,
    };
  });

  const extraFiles: ResidentExtraFileEntry[] = [...folder.entries()]
    .filter(([fileName]) => !slotFileNames.has(fileName))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([relPath, file]) => ({
      relPath,
      bytes: residentDocumentBytes(file.content),
      modifiedAt: file.modifiedAt,
    }));

  return {
    residentPubkey,
    dir: native ? native.dir : residentDocumentsDir(residentPubkey),
    source: native ? "native" : "folder",
    nativeRuntime: native ? native.runtime : null,
    documents,
    extraFiles,
    hash: residentDocumentsFolderHash(residentPubkey),
  };
}

function readMockResidentDocument(
  residentPubkey: string,
  target: ResidentDocumentTarget,
): ResidentDocumentContent {
  const file = residentDocumentFolder(residentPubkey).get(
    residentDocumentFileName(residentPubkey, target),
  );
  return {
    target,
    exists: file !== undefined,
    content: file?.content ?? "",
    hash: file ? residentDocumentHash(file.content) : null,
    modifiedAt: file?.modifiedAt ?? null,
  };
}

function writeMockResidentDocument(
  residentPubkey: string,
  target: ResidentDocumentTarget,
  content: string,
  expectedHash: string | null,
): ResidentDocumentWriteReceipt {
  const fileName = residentDocumentFileName(residentPubkey, target);
  const folder = ensureResidentDocumentFolder(residentPubkey);
  const current = folder.get(fileName);
  const currentHash = current ? residentDocumentHash(current.content) : null;

  if (expectedHash !== currentHash) {
    // Mirror the Rust command: the editor offers a reload instead of clobbering.
    throw new Error(`${RESIDENT_DOCUMENT_CONFLICT_PREFIX}${currentHash ?? ""}`);
  }

  mockResidentDocumentClock += 1;
  const modifiedAt = mockResidentDocumentClock;
  folder.set(fileName, { content, modifiedAt });

  // A running harness was spawned with the older folder, so it needs a restart.
  const agent = mockManagedAgents.find(
    (candidate) =>
      candidate.pubkey.toLowerCase() === residentPubkey.toLowerCase(),
  );
  if (agent && agent.status === "running") {
    agent.needs_restart = true;
  }

  return {
    target,
    hash: residentDocumentHash(content),
    documentsHash: residentDocumentsFolderHash(residentPubkey),
    bytes: residentDocumentBytes(content),
    modifiedAt,
  };
}

function resetMockPersonas(config?: E2eConfig) {
  const now = new Date().toISOString();
  const activePersonaIds = new Set(config?.mock?.activePersonaIds ?? []);
  const builtInPersonas = [
    {
      id: "builtin:fizz",
      display_name: "Luca",
      avatar_url: null,
      system_prompt:
        "You are Luca, Polyphonic's optional conversational operator.",
    },
    {
      id: "builtin:fifty",
      display_name: "Fifty",
      avatar_url: null,
      system_prompt: "You are Fifty.",
    },
    {
      id: "builtin:trinity",
      display_name: "Trinity",
      avatar_url: null,
      system_prompt: "You are Trinity.",
    },
    {
      id: "builtin:direct-runtime:claude",
      display_name: "Claude Code",
      avatar_url: null,
      system_prompt: "You are Claude Code, working directly inside Polyphonic.",
      runtime: "claude",
    },
    {
      id: "builtin:direct-runtime:codex",
      display_name: "Codex",
      avatar_url: null,
      system_prompt: "You are Codex, working directly inside Polyphonic.",
      runtime: "codex",
    },
    {
      id: "builtin:honey",
      display_name: "Honey",
      avatar_url: null,
      system_prompt: "You are Honey.",
    },
    {
      id: "builtin:bumble",
      display_name: "Bumble",
      avatar_url: null,
      system_prompt: "You are Bumble.",
    },
    {
      id: "builtin:mira",
      display_name: "Mira",
      avatar_url: null,
      system_prompt:
        "Mira investigates questions using original sources and calibrated evidence.",
    },
    {
      id: "builtin:coda",
      display_name: "Coda",
      avatar_url: null,
      system_prompt:
        "Coda writes and edits while preserving the person's voice and factual intent.",
    },
  ];
  mockPersonas = builtInPersonas.map((persona) => ({
    id: persona.id,
    display_name: persona.display_name,
    avatar_url: persona.avatar_url,
    system_prompt: persona.system_prompt,
    runtime: persona.runtime ?? null,
    model: null,
    provider: null,
    name_pool: [],
    is_builtin: true,
    is_active: activePersonaIds.has(persona.id),
    source_team: null,
    created_at: now,
    updated_at: now,
  }));

  for (const persona of config?.mock?.personas ?? []) {
    mockPersonas.push({
      id: persona.id ?? crypto.randomUUID(),
      display_name: persona.displayName,
      avatar_url: persona.avatarUrl ?? null,
      system_prompt: persona.systemPrompt,
      runtime: persona.runtime ?? null,
      model: persona.model ?? null,
      provider: persona.provider ?? null,
      name_pool: persona.namePool ?? [],
      is_builtin: false,
      is_active: persona.isActive ?? true,
      source_team: persona.sourceTeam ?? null,
      env_vars: { ...(persona.envVars ?? {}) },
      created_at: now,
      updated_at: now,
    });
  }
}

function resetMockTeams(config?: E2eConfig) {
  const now = new Date().toISOString();
  mockTeams = [
    {
      id: "team-engineering-001",
      name: "Engineering",
      description: "Core engineering personas",
      persona_ids: [],
      is_builtin: false,
      source_dir: null,
      is_symlink: false,
      symlink_target: null,
      version: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: "team-research-002",
      name: "Research Agents",
      description: "Directory-backed research team",
      persona_ids: [],
      is_builtin: false,
      source_dir: "/Users/dev/agents/research",
      is_symlink: false,
      symlink_target: null,
      version: "1.2.0",
      created_at: now,
      updated_at: now,
    },
    {
      id: "team-platform-003",
      name: "Platform Tools",
      description: "Symlinked platform team",
      persona_ids: [],
      is_builtin: false,
      source_dir: "/Users/dev/agents/platform",
      is_symlink: true,
      symlink_target: "/opt/shared-teams/platform",
      version: "2.0.1",
      created_at: now,
      updated_at: now,
    },
  ];

  for (const team of config?.mock?.teams ?? []) {
    mockTeams.push({
      id: team.id ?? crypto.randomUUID(),
      name: team.name,
      description: team.description ?? null,
      persona_ids: [...team.personaIds],
      is_builtin: false,
      source_dir: null,
      is_symlink: false,
      symlink_target: null,
      version: null,
      created_at: now,
      updated_at: now,
    });
  }
}

function seedMockSearchProfiles(config?: E2eConfig) {
  for (const seed of config?.mock?.searchProfiles ?? []) {
    const pubkey = seed.pubkey.toLowerCase();
    const profile = {
      pubkey,
      display_name: seed.displayName,
      avatar_url: seed.avatarUrl ?? null,
      about: seed.about ?? null,
      nip05_handle: seed.nip05Handle ?? null,
      owner_pubkey: seed.ownerPubkey ?? null,
      is_agent: seed.isAgent ?? false,
      has_profile_event: true,
    };
    mockProfiles.set(pubkey, profile);
    applyMockDisplayName(pubkey, seed.displayName);
    if (seed.isAgent) {
      mockAgentPubkeys.add(pubkey);
    }
  }
}

function getMockProfileByPubkey(pubkey: string): RawProfile | null {
  const normalizedPubkey = pubkey.toLowerCase();
  const existing = mockProfiles.get(normalizedPubkey);
  if (existing) {
    return existing;
  }

  if (!mockDisplayNames.has(normalizedPubkey)) {
    return null;
  }

  return {
    pubkey: normalizedPubkey,
    display_name: mockDisplayNames.get(normalizedPubkey) ?? null,
    name: mockKind0Names.get(normalizedPubkey) ?? null,
    avatar_url: null,
    about: null,
    nip05_handle: null,
    owner_pubkey: null,
    is_agent: mockAgentPubkeys.has(normalizedPubkey),
    has_profile_event: true,
  };
}

function listMockProfiles(): RawProfile[] {
  const pubkeys = new Set<string>([
    ...mockProfiles.keys(),
    ...mockDisplayNames.keys(),
    DEFAULT_REAL_IDENTITY.pubkey,
  ]);

  return [...pubkeys]
    .map((pubkey) => getMockProfileByPubkey(pubkey))
    .filter((profile): profile is RawProfile => profile !== null);
}

function listMockChannels(config?: E2eConfig): RawChannelWithMembership[] {
  return mockChannels.map((channel) => toRawChannel(channel, config));
}

function getMockChannel(channelId: string): MockChannel {
  const channel = mockChannels.find((candidate) => candidate.id === channelId);
  if (!channel) {
    throw new Error(`Channel ${channelId} not found.`);
  }

  return channel;
}

function getMockMemberPubkey(config: E2eConfig | undefined): string {
  return getActiveIdentity(config)?.pubkey ?? getMockIdentity().pubkey;
}

function getMockMemberDisplayName(config: E2eConfig | undefined): string {
  return getActiveIdentity(config)?.username ?? getMockIdentity().displayName;
}

function createCurrentMember(
  config: E2eConfig | undefined,
  role: RawChannelMember["role"],
): RawChannelMember {
  return {
    pubkey: getMockMemberPubkey(config),
    role,
    joined_at: new Date().toISOString(),
    display_name: getMockMemberDisplayName(config),
  };
}

const mockChannels: MockChannel[] = [
  createMockChannel({
    id: STARTER_GENERAL_CHANNEL_ID,
    name: STARTER_GENERAL_CHANNEL_NAME,
    channel_type: "stream",
    visibility: "open",
    description: "General discussion for everyone",
    topic: "Company-wide updates",
    purpose: "Coordinate day-to-day work and unblock the team.",
    last_message_at: isoMinutesAgo(5),
    archived_at: null,
    created_by: MOCK_IDENTITY_PUBKEY,
    topic_set_by: MOCK_IDENTITY_PUBKEY,
    topic_set_at: isoMinutesAgo(90),
    purpose_set_by: MOCK_IDENTITY_PUBKEY,
    purpose_set_at: isoMinutesAgo(80),
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1440,
    updated_minutes_ago: 5,
    members: [
      createMockMember(MOCK_IDENTITY_PUBKEY, "owner", 1440),
      createMockMember(ALICE_PUBKEY, "admin", 1200),
      createMockMember(BOB_PUBKEY, "member", 960),
      createMockMember(PROFILE_ONLY_AGENT_PUBKEY, "member", 840),
    ],
  }),
  createMockChannel({
    id: STARTER_WELCOME_CHANNEL_ID,
    name: STARTER_WELCOME_CHANNEL_NAME,
    channel_type: "stream",
    visibility: "open",
    description: "Say hi, ask a question, or share what brought you here.",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: MOCK_IDENTITY_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1440,
    updated_minutes_ago: 1440,
    members: [createMockMember(MOCK_IDENTITY_PUBKEY, "owner", 1440)],
  }),
  createMockChannel({
    id: "9dae0116-799b-5071-a0a8-fdd30a91a35d",
    name: "random",
    channel_type: "stream",
    visibility: "open",
    description: "Off-topic, fun stuff",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1400,
    updated_minutes_ago: 1400,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 1400),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 1300),
      createMockMember(BOB_PUBKEY, "member", 1000),
    ],
  }),
  // Reproduces the all-replies-window regression (NIP-RS Fix A): a busy
  // single-thread channel whose top-level root has scrolled past the history
  // limit. `last_message_at` is a far-future timestamp standing in for the
  // backend's reply-inclusive MAX(created_at) — it is NEWER than any top-level
  // message the window can load, so falling back to it would advance the
  // channel marker past unread replies. Seeded as its own channel so existing
  // channels' unread state is undisturbed.
  createMockChannel({
    id: "fa11bac0-0000-4000-8000-000000000012",
    name: "all-replies",
    channel_type: "stream",
    visibility: "open",
    description: "Single-thread channel with the root past the history limit",
    topic: null,
    purpose: null,
    last_message_at: new Date("2999-01-01T00:00:00.000Z").toISOString(),
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1400,
    updated_minutes_ago: 1400,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 1400),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 1300),
    ],
  }),
  createMockChannel({
    id: "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e",
    name: "design",
    channel_type: "stream",
    visibility: "open",
    description: "Design system and UX discussions with engineering partners",
    topic: null,
    purpose: null,
    last_message_at: isoMinutesAgo(120),
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1350,
    updated_minutes_ago: 120,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 1350),
      createMockMember(BOB_PUBKEY, "member", 1100),
    ],
  }),
  createMockChannel({
    id: "c6f3a9b2-4d55-5a23-bf78-5b9e2g3c5d6f",
    name: "sales",
    channel_type: "stream",
    visibility: "open",
    description: "Sales team coordination and pipeline updates",
    topic: "Q1 targets",
    purpose: null,
    last_message_at: isoMinutesAgo(30),
    archived_at: null,
    created_by: BOB_PUBKEY,
    topic_set_by: BOB_PUBKEY,
    topic_set_at: isoMinutesAgo(200),
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1300,
    updated_minutes_ago: 30,
    members: [
      createMockMember(BOB_PUBKEY, "owner", 1300),
      createMockMember(CHARLIE_PUBKEY, "member", 900),
    ],
  }),
  createMockChannel({
    id: "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9",
    name: "engineering",
    channel_type: "stream",
    visibility: "open",
    description: "Engineering discussions",
    topic: "Desktop release train",
    purpose: "Track implementation details and release readiness.",
    last_message_at: isoMinutesAgo(42),
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: ALICE_PUBKEY,
    topic_set_at: isoMinutesAgo(120),
    purpose_set_by: ALICE_PUBKEY,
    purpose_set_at: isoMinutesAgo(130),
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1320,
    updated_minutes_ago: 42,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 1320),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 1180),
      createMockMember(BOB_PUBKEY, "member", 900),
    ],
  }),
  createMockChannel({
    id: "94a444a4-c0a3-5966-ab05-530c6ddc2301",
    name: "agents",
    channel_type: "stream",
    visibility: "open",
    description: "AI agent testing and collaboration",
    topic: "Coordination board",
    purpose: "Track agent work and relay activity.",
    last_message_at: isoMinutesAgo(15),
    archived_at: null,
    created_by: MOCK_IDENTITY_PUBKEY,
    topic_set_by: MOCK_IDENTITY_PUBKEY,
    topic_set_at: isoMinutesAgo(60),
    purpose_set_by: MOCK_IDENTITY_PUBKEY,
    purpose_set_at: isoMinutesAgo(65),
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 1000,
    updated_minutes_ago: 15,
    members: [
      createMockMember(MOCK_IDENTITY_PUBKEY, "owner", 1000),
      createMockMember(CHARLIE_PUBKEY, "bot", 800),
      createMockMember(OWNED_RELAY_AGENT_PUBKEY, "member", 600),
    ],
  }),
  createMockChannel({
    id: "a27e1ee9-76a6-5bdf-a5d5-1d85610dad11",
    name: "watercooler",
    channel_type: "forum",
    visibility: "open",
    description: "Casual forum for async discussions",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 900,
    updated_minutes_ago: 900,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 900),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 750),
    ],
  }),
  createMockChannel({
    id: "1be1dcdb-4c31-5a8c-81de-ac102552ca10",
    name: "announcements",
    channel_type: "forum",
    visibility: "private",
    description: "Company announcements",
    topic: "Leadership updates",
    purpose: "Read-only announcements for the community.",
    last_message_at: null,
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: ALICE_PUBKEY,
    topic_set_at: isoMinutesAgo(200),
    purpose_set_by: ALICE_PUBKEY,
    purpose_set_at: isoMinutesAgo(210),
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 880,
    updated_minutes_ago: 200,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 880),
      createMockMember(MOCK_IDENTITY_PUBKEY, "guest", 700),
    ],
  }),
  createMockChannel({
    id: "3c2d9f0a-1b44-5e77-9a21-6f8b0c4d2e91",
    name: "secret-projects",
    channel_type: "stream",
    visibility: "private",
    description: "Private project room",
    topic: "Skunkworks",
    purpose: "Coordinate confidential project work.",
    last_message_at: null,
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: ALICE_PUBKEY,
    topic_set_at: isoMinutesAgo(120),
    purpose_set_by: ALICE_PUBKEY,
    purpose_set_at: isoMinutesAgo(130),
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 600,
    updated_minutes_ago: 120,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 600),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 540),
    ],
  }),
  createMockChannel({
    id: "f48efb06-0c93-5025-aac9-2e646bb6bfa8",
    name: "alice-tyler",
    channel_type: "dm",
    visibility: "private",
    description: "DM between alice and tyler",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: 2,
    nip29_group_id: null,
    created_minutes_ago: 720,
    updated_minutes_ago: 720,
    participants: ["alice", "tyler"],
    participant_pubkeys: [ALICE_PUBKEY, MOCK_IDENTITY_PUBKEY],
    members: [
      createMockMember(ALICE_PUBKEY, "member", 720),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 720),
    ],
  }),
  createMockChannel({
    id: "7eb9f239-9393-50b0-bd76-d85eef0511c7",
    name: "bob-tyler",
    channel_type: "dm",
    visibility: "private",
    description: "DM between bob and tyler",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: BOB_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: 2,
    nip29_group_id: null,
    created_minutes_ago: 700,
    updated_minutes_ago: 700,
    participants: ["bob", "tyler"],
    participant_pubkeys: [BOB_PUBKEY, MOCK_IDENTITY_PUBKEY],
    members: [
      createMockMember(BOB_PUBKEY, "member", 700),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 700),
    ],
  }),
  // Generic-named DM — name is "DM" so resolveChannelDisplayLabel must resolve
  // the participant display name instead of returning the raw channel name.
  // Used by agent-snapshot-send.spec.ts to prove picker/search/memgate/done
  // all use the same resolved label from useUsersBatchQuery.
  createMockChannel({
    id: "d1ec7000-d000-4000-8000-000000000001",
    name: "DM",
    channel_type: "dm",
    visibility: "private",
    description: "Generic-named DM with charlie",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: CHARLIE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: 2,
    nip29_group_id: null,
    created_minutes_ago: 680,
    updated_minutes_ago: 680,
    participants: ["charlie", "tyler"],
    participant_pubkeys: [CHARLIE_PUBKEY, MOCK_IDENTITY_PUBKEY],
    members: [
      createMockMember(CHARLIE_PUBKEY, "member", 680),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 680),
    ],
  }),
  // Generic-named Group DM — name "Group DM (3)" so resolveChannelDisplayLabel
  // must resolve all OTHER participants' display names (bob, charlie).
  // Used by agent-snapshot-send.spec.ts group-DM label test.
  // NOTE: participants are BOB + CHARLIE (not ALICE, which conflicts with
  // ANALYST_PUBKEY in managed-agent tests).
  createMockChannel({
    id: "d1ec7000-d000-4000-8000-000000000003",
    name: "Group DM (3)",
    channel_type: "dm",
    visibility: "private",
    description: "Generic-named group DM with bob and charlie",
    topic: null,
    purpose: null,
    last_message_at: null,
    archived_at: null,
    created_by: BOB_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: 3,
    nip29_group_id: null,
    created_minutes_ago: 660,
    updated_minutes_ago: 660,
    participants: ["bob", "charlie", "tyler"],
    participant_pubkeys: [BOB_PUBKEY, CHARLIE_PUBKEY, MOCK_IDENTITY_PUBKEY],
    members: [
      createMockMember(BOB_PUBKEY, "member", 660),
      createMockMember(CHARLIE_PUBKEY, "member", 660),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 660),
    ],
  }),
  // Deep history channel for the load-older-under-virtualization E2E. Seeded
  // with more messages than CHANNEL_HISTORY_LIMIT (300) so the initial load
  // windows to the newest page and a `fetchOlder` (until-cursor) prepend has
  // genuinely older rows to add — exercising the scroll-restore anchor under
  // virtualization. Its own channel so existing channels' row-index and unread
  // assertions stay undisturbed.
  createMockChannel({
    id: "feedf00d-0000-4000-8000-000000000007",
    name: "deep-history",
    channel_type: "stream",
    visibility: "open",
    description: "Channel with paginated history for load-older tests",
    topic: null,
    purpose: null,
    last_message_at: isoMinutesAgo(1),
    archived_at: null,
    created_by: ALICE_PUBKEY,
    topic_set_by: null,
    topic_set_at: null,
    purpose_set_by: null,
    purpose_set_at: null,
    topic_required: false,
    max_members: null,
    nip29_group_id: null,
    created_minutes_ago: 2000,
    updated_minutes_ago: 1,
    members: [
      createMockMember(ALICE_PUBKEY, "owner", 2000),
      createMockMember(MOCK_IDENTITY_PUBKEY, "member", 1900),
    ],
  }),
];

const mockMessages = new Map<string, RelayEvent[]>();

// ── Exchange objects (kind 30178) ──────────────────────────────────────────
// One head per exchange, owner-authored, exactly as the relay would hold it.
// `spent` is NOT stored here either: it is counted from the turn-tagged
// messages the mock relay has accepted, unioned with the seed's head start —
// the same derivation `luca_protocol::ExchangeRecordV1` documents, so a spec
// that emits volleys watches the number move for the right reason.
type MockExchangeRecord = {
  protocol: "luca.exchange.v1";
  exchange_id: string;
  owner: string;
  members: string[];
  conversation_id: string;
  root_event_id: string;
  parent_exchange_id: string | null;
  depth: number;
  bucket: number;
  state: "open" | "closed";
  deadline: number;
  opened_by: string;
};

type MockExchange = {
  record: MockExchangeRecord;
  /** Turns already spoken before this page loaded (turns 1..seededSpent). */
  seededSpent: number;
  /** Seed override; cleared the moment the owner decides anything. */
  forcedPhase: MockExchangePhase | null;
};

type MockExchangePhase = "open" | "paused" | "closed" | "expired";

const EXCHANGE_GO_INCREMENT = 3;
const EXCHANGE_TTL_SECONDS = 30 * 60;

let mockExchanges: MockExchange[] = [];

function mockExchangeFromSeed(
  seed: MockExchangeSeed,
  config?: E2eConfig,
): MockExchange {
  const owner = getMockMemberPubkey(config);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const members = [...(seed.members ?? [])]
    .map((member) => member.toLowerCase())
    .sort();
  const conversationId =
    seed.conversationId ??
    mockChannels.find((channel) => channel.name === seed.channelName)?.id ??
    STARTER_GENERAL_CHANNEL_ID;
  return {
    record: {
      protocol: "luca.exchange.v1",
      exchange_id: (seed.exchangeId ?? mockEventId()).toLowerCase(),
      owner: (seed.owner ?? owner).toLowerCase(),
      members,
      conversation_id: conversationId,
      root_event_id: (seed.rootEventId ?? mockEventId()).toLowerCase(),
      parent_exchange_id: seed.parentExchangeId ?? null,
      depth: seed.depth ?? 1,
      bucket: seed.bucket ?? 3,
      state: seed.state ?? "open",
      deadline: seed.deadline ?? nowSeconds + EXCHANGE_TTL_SECONDS,
      opened_by: (seed.openedBy ?? members[0] ?? owner).toLowerCase(),
    },
    seededSpent: seed.spent ?? 0,
    forcedPhase: seed.phase ?? null,
  };
}

// ── Runtime tasks, proposals and questions (WP-14) ──────────────────────────
// The lists the desktop keeps in native memory, seeded per spec. A respond or
// an answer removes its item and announces it, as the native host does.
let mockRuntimeTasks: MockRuntimeTaskSeed[] = [];
let mockRuntimeTaskProposals: MockRuntimeTaskProposalSeed[] = [];
let mockManagedInputs: MockManagedInputSeed[] = [];
let mockProjectProposals: MockProjectProposalSeed[] = [];

function mockRoomId(seed: { conversationId?: string; channelName?: string }) {
  return (
    seed.conversationId ??
    mockChannels.find((channel) => channel.name === seed.channelName)?.id ??
    STARTER_GENERAL_CHANNEL_ID
  );
}

function mockRuntimeTaskProjection(seed: MockRuntimeTaskSeed) {
  const finished = ["succeeded", "stopped", "failed", "interrupted"].includes(
    seed.state,
  );
  return {
    taskId: seed.taskId,
    conversationId: mockRoomId(seed),
    residentPubkey: seed.residentPubkey,
    runtimeFamily: seed.runtimeFamily,
    summary: seed.summary,
    workingFolder: seed.workingFolder ?? "/synthetic/projects/studio",
    permissionMode: "normal",
    operation: seed.operation ?? "new_task",
    controlOwner: seed.controlOwner ?? "polyphonic",
    targetLabel: seed.targetLabel ?? null,
    state: seed.state,
    providerSessionId: seed.providerSessionId ?? null,
    currentStep: finished ? null : "Working",
    completedSteps: finished ? 1 : 0,
    steps: [],
    startedAt: seed.startedAt,
    updatedAt: seed.updatedAt ?? seed.completedAt ?? seed.startedAt,
    completedAt: seed.completedAt ?? null,
    error: seed.error ?? null,
    canRetry: seed.canRetry ?? false,
    retryOfTaskId: null,
    deliveryState: null,
    deliveryCanRetry: false,
  };
}

function mockRuntimeTaskProposal(seed: MockRuntimeTaskProposalSeed) {
  return {
    proposalId: seed.proposalId,
    conversationId: mockRoomId(seed),
    residentPubkey: seed.residentPubkey,
    runtimeFamily: seed.runtimeFamily,
    summary: seed.summary,
    operation: seed.operation ?? "new_task",
    sourceId: seed.sourceId ?? null,
    sessionId: seed.sessionId ?? null,
    targetLabel: seed.targetLabel ?? null,
    targetWorkingFolder: seed.targetWorkingFolder ?? null,
    createdAt: seed.createdAt,
  };
}

function mockProjectProposal(
  seed: MockProjectProposalSeed,
  ownerPubkey: string,
) {
  return {
    requestId: seed.requestId,
    kind: "new_project",
    ownerPubkey,
    residentPubkey: seed.residentPubkey,
    conversationId: mockRoomId(seed),
    projectName: seed.projectName,
    purpose: seed.purpose,
    chatName: "general",
    residentPubkeys: [seed.residentPubkey, ...(seed.includeResidents ?? [])],
    createdAt: seed.createdAt,
  };
}

function resetMockRuntimeWork(config?: E2eConfig) {
  mockRuntimeTasks = structuredClone(config?.mock?.runtimeTasks ?? []);
  mockRuntimeTaskProposals = structuredClone(
    config?.mock?.runtimeTaskProposals ?? [],
  );
  mockManagedInputs = structuredClone(config?.mock?.managedInputs ?? []);
  mockProjectProposals = structuredClone(config?.mock?.projectProposals ?? []);
}

function resetMockExchanges(config?: E2eConfig) {
  mockExchanges = (config?.mock?.exchanges ?? []).map((seed) =>
    mockExchangeFromSeed(seed, config),
  );
}

function findMockExchange(exchangeId: unknown): MockExchange | undefined {
  if (typeof exchangeId !== "string") return undefined;
  const wanted = exchangeId.toLowerCase();
  return mockExchanges.find(
    (exchange) => exchange.record.exchange_id === wanted,
  );
}

/** Turns the mock relay has accepted for this exchange (resident-authored). */
function mockExchangeSpent(exchange: MockExchange): number {
  const turns = new Set<number>();
  for (let turn = 1; turn <= exchange.seededSpent; turn += 1) turns.add(turn);
  for (const events of mockMessages.values()) {
    for (const event of events) {
      if (event.pubkey.toLowerCase() === exchange.record.owner) continue;
      for (const tag of event.tags) {
        if (tag[0] !== EXCHANGE_TAG) continue;
        if (tag[1]?.toLowerCase() !== exchange.record.exchange_id) continue;
        const turn = Number.parseInt(tag[2] ?? "", 10);
        if (Number.isInteger(turn) && turn > 0) turns.add(turn);
      }
    }
  }
  return turns.size;
}

function mockExchangePhase(
  exchange: MockExchange,
  spent: number,
): MockExchangePhase {
  if (exchange.forcedPhase) return exchange.forcedPhase;
  if (exchange.record.state === "closed") return "closed";
  if (Math.floor(Date.now() / 1000) > exchange.record.deadline) {
    return "expired";
  }
  return spent >= exchange.record.bucket ? "paused" : "open";
}

/** The `ExchangeSnapshot` shape both exchange commands return. */
function mockExchangeSnapshot(exchange: MockExchange) {
  const spent = mockExchangeSpent(exchange);
  return {
    record: exchange.record,
    spent,
    remaining: Math.max(0, exchange.record.bucket - spent),
    phase: mockExchangePhase(exchange, spent),
  };
}

function mockExchangeHeadEvent(exchange: MockExchange): RelayEvent {
  return createMockEvent(
    KIND_LUCA_EXCHANGE,
    JSON.stringify(exchange.record),
    [
      ["d", exchange.record.exchange_id],
      ...exchange.record.members.map((member) => ["p", member]),
    ],
    exchange.record.owner,
  );
}

const mockUserStatuses: RelayEvent[] = [];
const mockReminderEvents: RelayEvent[] = [];
let mockRelayMembers: RawRelayMember[] = [];
const mockSockets = new Map<number, MockSocket>();
let mockWebsocketSendMutexWedged = false;
let mockClosedChannelLiveSubscription = false;
const realSockets = new Map<number, WebSocket>();
let mockManagedAgents: MockManagedAgent[] = [];

let mockMcpConnectionSequence = 1;
let mockLucaMcpRegistry: LucaMcpRegistryV1 = {
  connections: [],
  grants: [],
  health: [],
};

function resetMockLucaMcpRegistry() {
  mockMcpConnectionSequence = 1;
  const connectionId = "11111111-1111-4111-8111-111111111111";
  mockLucaMcpRegistry = {
    connections: [
      {
        schemaVersion: 1,
        connectionId,
        name: "Local project tools",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem"],
        enabled: true,
        environment: [],
        createdAt: "2026-08-09T00:00:00Z",
        updatedAt: "2026-08-09T00:00:00Z",
      },
    ],
    grants: mockManagedAgents[0]
      ? [
          {
            schemaVersion: 1,
            connectionId,
            residentPubkey: mockManagedAgents[0].pubkey,
            grantedAt: "2026-08-09T00:00:00Z",
          },
        ]
      : [],
    health: [
      {
        connectionId,
        readiness: "ready",
        toolCount: 4,
        lastTestedAt: "2026-08-09T00:00:00Z",
        errorCode: null,
        diagnostic: "MCP initialize and tools/list succeeded.",
      },
    ],
  };
}

// Mutable `save_subscriptions` table mirror — TEST-ONLY.
//
// Cloned from `activeConfig.mock.saveSubscriptions` at install time, then
// mutated by `create_save_subscription` / `delete_save_subscription` /
// `merge_save_subscription_kinds` / `remove_save_subscription_kind` exactly
// as the real SQLite-backed Rust commands would (see `archive/store.rs`).
// This lets E2E specs drive the fresh-internal-repair path (start from `[]`,
// reconcile, observe a kind-24200 row appear) and OSS toggle ON/OFF, neither
// of which an immutable seed can represent.
type MockSaveSubscriptionRow = {
  scope_type: string;
  scope_value: string;
  kinds: string; // JSON-encoded integer array, e.g. "[9,40002]"
};
let mockSaveSubscriptions: MockSaveSubscriptionRow[] = [];

function resetMockSaveSubscriptions(config: E2eConfig | undefined) {
  mockSaveSubscriptions = (config?.mock?.saveSubscriptions ?? []).map((s) => ({
    ...s,
  }));
}

// Mesh-compute mock state — TEST-ONLY.
//
// This entire module (e2eBridge.ts) is loaded only when `window.__BUZZ_E2E__`
// is set by the Playwright harness; it never runs in a shipped build. These
// handlers stub the `mesh_*` Tauri commands with the SHAPES the UI expects
// (availability, node status, preset) so the desktop UI flow can be exercised
// in a browser. They deliberately do NOT model real admission, real inference,
// or real mesh routing — those are proven by the Rust layer-2 tests and the
// on-hardware layer-1 example. Do not port any of this into production code.
const mockMeshState: {
  admitted: boolean;
  models: Array<{ id: string; name: string | null }>;
  denyReason: string;
  nodeState: "off" | "running";
  nodeMode: "serve" | "client" | null;
} = {
  admitted: true,
  models: [
    { id: "hf://demo/SmolLM2-135M-Instruct-GGUF:Q4_K_M", name: "SmolLM2 135M" },
  ],
  denyReason: "not a relay member",
  nodeState: "off",
  nodeMode: null,
};

function resetMockMesh() {
  mockMeshState.admitted = true;
  mockMeshState.models = [
    { id: "hf://demo/SmolLM2-135M-Instruct-GGUF:Q4_K_M", name: "SmolLM2 135M" },
  ];
  mockMeshState.denyReason = "not a relay member";
  mockMeshState.nodeState = "off";
  mockMeshState.nodeMode = null;
}
let mockPersonas: RawPersona[] = [];
let mockTeams: RawTeam[] = [];
// Listeners registered via the mock __TAURI_INTERNALS__.listen — keyed by event name.
const tauriEventListeners = new Map<string, Set<() => void>>();
const openedExternalUrls: string[] = [];
/**
 * Every `open_channel_popout` the app asked for. Playwright cannot observe a
 * real second native window, so the affordance is verified by what it
 * requested — channel and title — rather than by a window appearing.
 */
const popoutWindowRequests: Array<{ channelId: string; title: string }> = [];
const defaultMockRelayAgents: RawRelayAgent[] = [
  {
    pubkey: ALICE_PUBKEY,
    name: "alice",
    agent_type: "goose",
    channels: ["general", "agents"],
    channel_ids: [
      "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
      "94a444a4-c0a3-5966-ab05-530c6ddc2301",
    ],
    capabilities: ["search", "summaries", "workflows"],
    status: "online",
    respond_to: "anyone",
    respond_to_allowlist: [],
  },
  {
    pubkey: CHARLIE_PUBKEY,
    name: "charlie",
    agent_type: "codex",
    channels: ["general"],
    channel_ids: ["9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50"],
    capabilities: ["code", "reviews"],
    status: "away",
    respond_to: "anyone",
    respond_to_allowlist: [],
  },
];
let mockRelayAgents: RawRelayAgent[] = defaultMockRelayAgents.map((agent) => ({
  ...agent,
  channels: [...agent.channels],
  channel_ids: [...agent.channel_ids],
  capabilities: [...agent.capabilities],
  respond_to_allowlist: [...(agent.respond_to_allowlist ?? [])],
}));

// ── Workflow mocks ─────────────────────────────────────────────────────────

type MockWorkflow = {
  id: string;
  name: string;
  owner_pubkey: string;
  channel_id: string | null;
  definition: Record<string, unknown>;
  status: "active" | "disabled" | "archived";
  created_at: number;
  updated_at: number;
};

type RawWorkflowTraceEntry = {
  step_id: string;
  status: string;
  output?: Record<string, unknown>;
  started_at?: number | null;
  completed_at?: number | null;
  error?: string | null;
};

type RawWorkflowRun = {
  id: string;
  workflow_id: string;
  status:
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "waiting_approval";
  current_step: number | null;
  execution_trace: RawWorkflowTraceEntry[];
  started_at: number | null;
  completed_at: number | null;
  error_message: string | null;
  created_at: number;
};

const mockWorkflows: MockWorkflow[] = [];
let mockWorkflowRuns: RawWorkflowRun[] = [];
let mockWorkflowIdCounter = 0;

function resetMockWorkflows() {
  mockWorkflows.length = 0;
  mockWorkflowRuns = [];
  mockWorkflowIdCounter = 0;
}

function parseWorkflowDefinition(
  yamlDefinition: string,
): Record<string, unknown> {
  const parsed = yamlParse(yamlDefinition);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Workflow definition must be a YAML object");
  }
  return parsed as Record<string, unknown>;
}

function handleGetChannelWorkflows(args: { channelId: string }) {
  return mockWorkflows.filter((w) => w.channel_id === args.channelId);
}

function handleGetChannelsWorkflows(args: { channelIds: string[] }) {
  const ids = new Set(args.channelIds);
  return mockWorkflows.filter(
    (w) => w.channel_id != null && ids.has(w.channel_id),
  );
}

function handleGetWorkflow(args: { workflowId: string }) {
  const workflow = mockWorkflows.find((w) => w.id === args.workflowId);
  if (!workflow) throw new Error(`Workflow ${args.workflowId} not found`);
  return workflow;
}

function handleCreateWorkflow(args: {
  channelId: string;
  yamlDefinition: string;
}) {
  mockWorkflowIdCounter += 1;
  const now = Math.floor(Date.now() / 1000);
  const definition = parseWorkflowDefinition(args.yamlDefinition);
  const name =
    typeof definition.name === "string"
      ? definition.name
      : `workflow_${mockWorkflowIdCounter}`;
  const workflow: MockWorkflow = {
    id: `mock-wf-${mockWorkflowIdCounter}`,
    name,
    owner_pubkey: MOCK_IDENTITY_PUBKEY,
    channel_id: args.channelId,
    definition,
    status: "active",
    created_at: now,
    updated_at: now,
  };
  mockWorkflows.push(workflow);

  const trigger = definition.trigger as Record<string, unknown> | undefined;
  return {
    ...workflow,
    webhook_secret:
      trigger?.on === "webhook"
        ? `mock-webhook-secret-${mockWorkflowIdCounter}`
        : undefined,
  };
}

function handleUpdateWorkflow(args: {
  workflowId: string;
  yamlDefinition: string;
}) {
  const workflow = mockWorkflows.find((w) => w.id === args.workflowId);
  if (!workflow) throw new Error(`Workflow ${args.workflowId} not found`);
  const definition = parseWorkflowDefinition(args.yamlDefinition);
  if (typeof definition.name === "string") workflow.name = definition.name;
  workflow.definition = definition;
  workflow.updated_at = Math.floor(Date.now() / 1000);

  const trigger = definition.trigger as Record<string, unknown> | undefined;
  return {
    ...workflow,
    webhook_secret:
      trigger?.on === "webhook"
        ? `mock-webhook-secret-${workflow.id}`
        : undefined,
  };
}

function handleDeleteWorkflow(args: { workflowId: string }) {
  const index = mockWorkflows.findIndex((w) => w.id === args.workflowId);
  if (index === -1) throw new Error(`Workflow ${args.workflowId} not found`);
  mockWorkflows.splice(index, 1);
  mockWorkflowRuns = mockWorkflowRuns.filter(
    (run) => run.workflow_id !== args.workflowId,
  );
}

function buildMockWorkflowRun(workflow: MockWorkflow): RawWorkflowRun {
  const createdAt = Math.floor(Date.now() / 1000);
  const rawSteps = Array.isArray(workflow.definition.steps)
    ? workflow.definition.steps
    : [];
  const executionTrace = rawSteps.map((candidate, index) => {
    const step =
      candidate && typeof candidate === "object"
        ? (candidate as Record<string, unknown>)
        : {};
    const startedAt = createdAt + index;
    const completedAt = startedAt + 1;
    const output: Record<string, unknown> = {};

    if (typeof step.action === "string") {
      output.action = step.action;
    }
    if (typeof step.name === "string" && step.name.trim().length > 0) {
      output.name = step.name;
    }
    if (typeof step.text === "string" && step.text.trim().length > 0) {
      output.preview = step.text;
    }

    return {
      step_id:
        typeof step.id === "string" && step.id.trim().length > 0
          ? step.id
          : `step_${index + 1}`,
      status: "completed",
      output,
      started_at: startedAt,
      completed_at: completedAt,
      error: null,
    };
  });

  const startedAt =
    executionTrace.length > 0
      ? (executionTrace[0].started_at ?? createdAt)
      : createdAt;
  const lastTraceEntry = executionTrace[executionTrace.length - 1];
  const completedAt =
    executionTrace.length > 0
      ? (lastTraceEntry?.completed_at ?? createdAt)
      : createdAt;

  return {
    id: `mock-run-${Date.now()}`,
    workflow_id: workflow.id,
    status: "completed",
    current_step: null,
    execution_trace: executionTrace,
    started_at: startedAt,
    completed_at: completedAt,
    error_message: null,
    created_at: createdAt,
  };
}

function handleTriggerWorkflow(args: { workflowId: string }) {
  const workflow = mockWorkflows.find((w) => w.id === args.workflowId);
  if (!workflow) throw new Error(`Workflow ${args.workflowId} not found`);
  const run = buildMockWorkflowRun(workflow);
  mockWorkflowRuns = [run, ...mockWorkflowRuns];
  return {
    run_id: run.id,
    workflow_id: workflow.id,
    status: run.status,
  };
}

function handleGetWorkflowRuns(args: {
  limit?: number | null;
  workflowId: string;
}) {
  const runs = mockWorkflowRuns.filter(
    (run) => run.workflow_id === args.workflowId,
  );
  return args.limit ? runs.slice(0, args.limit) : runs;
}

function handleGetRunApprovals(_args: { workflowId: string; runId: string }) {
  return [];
}

const mockProfiles = new Map<string, RawProfile>([
  [
    MOCK_IDENTITY_PUBKEY,
    {
      pubkey: MOCK_IDENTITY_PUBKEY,
      display_name: DEFAULT_MOCK_IDENTITY.display_name,
      avatar_url: null,
      about: null,
      nip05_handle: null,
      owner_pubkey: null,
      is_agent: false,
      has_profile_event: true,
    },
  ],
  // alice, bob, and charlie are intentionally NOT seeded here — they are
  // covered by mockDisplayNames + mockAgentPubkeys and synthesised on demand
  // by getMockProfileByPubkey. Static seeds would cause ensureMockProfile to
  // return has_profile_event:true when alice/bob/charlie are used as the
  // active first-run identity, incorrectly skipping onboarding page 1.
  [
    PROFILE_ONLY_AGENT_PUBKEY,
    {
      pubkey: PROFILE_ONLY_AGENT_PUBKEY,
      display_name: "mira",
      avatar_url: null,
      about: null,
      nip05_handle: null,
      owner_pubkey: MOCK_IDENTITY_PUBKEY,
      is_agent: true,
      has_profile_event: true,
    },
  ],
  [
    OWNED_RELAY_AGENT_PUBKEY,
    {
      pubkey: OWNED_RELAY_AGENT_PUBKEY,
      display_name: "nadia",
      avatar_url: null,
      about: null,
      nip05_handle: null,
      owner_pubkey: MOCK_IDENTITY_PUBKEY,
      is_agent: true,
      has_profile_event: true,
    },
  ],
]);
const mockPresence = new Map<string, PresenceStatus>([
  [MOCK_IDENTITY_PUBKEY, "offline"],
  [DEFAULT_REAL_IDENTITY.pubkey, "offline"],
  [ALICE_PUBKEY, "online"],
  [BOB_PUBKEY, "away"],
  [CHARLIE_PUBKEY, "online"],
  [PROFILE_ONLY_AGENT_PUBKEY, "online"],
  [OWNED_RELAY_AGENT_PUBKEY, "online"],
  [OUTSIDER_PUBKEY, "offline"],
]);
const mockFeedOverrides: RawHomeFeedResponse["feed"] = {
  mentions: [],
  needs_action: [],
  activity: [],
  agent_activity: [],
};

let installed = false;
let nextSocketId = 1;

function syncMockRelayAgentsFromManagedAgents() {
  const baseAgents = mockRelayAgents.filter(
    (agent) =>
      !mockManagedAgents.some((managed) => managed.pubkey === agent.pubkey),
  );
  const managedAgentsAsRelay: RawRelayAgent[] = mockManagedAgents.map(
    (agent) => {
      const memberships = getManagedAgentRelayMembership(agent.pubkey);

      return {
        pubkey: agent.pubkey,
        name: agent.name,
        agent_type: agent.agent_command,
        channels: memberships.channels,
        channel_ids: memberships.channelIds,
        capabilities: ["messages", "channels", "mcp"],
        status:
          agent.status === "running" || agent.status === "deployed"
            ? "online"
            : "offline",
        respond_to: agent.respond_to,
        respond_to_allowlist: [...agent.respond_to_allowlist],
      };
    },
  );

  mockRelayAgents = [...baseAgents, ...managedAgentsAsRelay];
}

function getManagedAgentRelayMembership(pubkey: string) {
  const memberships = mockChannels.filter((channel) =>
    channel.members.some((member) => member.pubkey === pubkey),
  );

  return {
    channelIds: memberships.map((channel) => channel.id),
    channels: memberships.map((channel) => channel.name),
  };
}

const MOCK_NATIVE_INBOX_GENERATED_AT = "2026-08-11T18:00:00.000Z";
const MOCK_NATIVE_INBOX_DIRECT_CREATED_AT = Math.floor(
  Date.parse("2026-08-11T17:58:00.000Z") / 1000,
);
const MOCK_NATIVE_INBOX_AGENT_CREATED_AT = Math.floor(
  Date.parse("2026-08-11T17:59:00.000Z") / 1000,
);

/**
 * Deterministic mirror of the trusted owner Inbox command.
 *
 * The fixture projects only exact mock memberships and locally managed agents.
 * It never starts a resident, mutates a conversation, or invents a source when
 * the mock bridge has no corresponding authority record.
 */
function handleGetLucaOwnerInbox(
  args: { since?: number; limit?: number },
  config: E2eConfig | undefined,
): RawOwnerNativeInboxResponse {
  const ownerPubkey = getMockMemberPubkey(config).toLowerCase();
  const admitted: RawOwnerNativeInboxPresentationItem[] = [];
  const authorizedConversations = mockChannels.filter((channel) =>
    channel.members.some(
      (member) => member.pubkey.toLowerCase() === ownerPubkey,
    ),
  );
  const directChannel = authorizedConversations
    .filter((channel) => channel.channel_type === "dm")
    .sort((left, right) => left.id.localeCompare(right.id))
    .find((channel) =>
      channel.members.some(
        (member) => member.pubkey.toLowerCase() !== ownerPubkey,
      ),
    );

  if (directChannel) {
    const authorPubkey = directChannel.members
      .map((member) => member.pubkey.toLowerCase())
      .find((pubkey) => pubkey !== ownerPubkey);
    if (authorPubkey) {
      admitted.push({
        source_event_id: "1".repeat(64),
        kind: 9,
        author_pubkey: authorPubkey,
        content: "A private update is waiting in this conversation.",
        created_at: MOCK_NATIVE_INBOX_DIRECT_CREATED_AT,
        channel_id: directChannel.id,
        channel_name: directChannel.name,
        channel_type: "direct",
        structural_tags: [
          ["h", directChannel.id],
          ["p", ownerPubkey],
        ],
        categories: ["direct"],
      });
    }
  }

  const managedRoom = mockManagedAgents
    .slice()
    .sort((left, right) => left.pubkey.localeCompare(right.pubkey))
    .map((agent) => {
      const memberships = getManagedAgentRelayMembership(agent.pubkey);
      const channel = authorizedConversations
        .filter((candidate) => candidate.channel_type !== "dm")
        .sort((left, right) => left.id.localeCompare(right.id))
        .find((candidate) => memberships.channelIds.includes(candidate.id));
      return channel ? { agent, channel } : null;
    })
    .find(
      (
        candidate,
      ): candidate is { agent: MockManagedAgent; channel: MockChannel } =>
        candidate !== null,
    );

  if (managedRoom) {
    admitted.push({
      source_event_id: "2".repeat(64),
      kind: 9,
      author_pubkey: managedRoom.agent.pubkey.toLowerCase(),
      content: `${managedRoom.agent.name} reporting in.`,
      created_at: MOCK_NATIVE_INBOX_AGENT_CREATED_AT,
      channel_id: managedRoom.channel.id,
      channel_name: managedRoom.channel.name,
      channel_type: "room",
      structural_tags: [
        ["h", managedRoom.channel.id],
        ["p", ownerPubkey],
      ],
      categories: ["agents"],
    });
  }

  const since = Math.max(0, args.since ?? 0);
  const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
  const presentationItems = admitted
    .filter((item) => item.created_at >= since)
    .sort(
      (left, right) =>
        right.created_at - left.created_at ||
        right.source_event_id.localeCompare(left.source_event_id),
    )
    .slice(0, limit);
  const directCount = presentationItems.filter((item) =>
    item.categories.includes("direct"),
  ).length;
  const agentCount = presentationItems.filter((item) =>
    item.categories.includes("agents"),
  ).length;
  const projectionItems = presentationItems
    .map((item) => {
      const primaryCategory = item.categories[0];
      const itemId = `mock-inbox:${primaryCategory}:${item.source_event_id}`;
      return {
        protocol: "luca.inbox.item.v1",
        item_id: itemId,
        owner_pubkey: ownerPubkey,
        viewer_pubkey: ownerPubkey,
        recipient_pubkeys: [
          ...new Set([ownerPubkey, item.author_pubkey.toLowerCase()]),
        ].sort(),
        kind: primaryCategory === "direct" ? "direct_message" : "agent_message",
        primary_category: primaryCategory,
        categories: ["all", primaryCategory],
        conversation_id: item.channel_id,
        source_event_id: item.source_event_id,
        preview: item.content,
        occurred_at: new Date(item.created_at * 1000).toISOString(),
        unread: false,
        acknowledged: false,
        handled: false,
        muted: false,
        requires_action: false,
      };
    })
    .sort((left, right) => left.item_id.localeCompare(right.item_id));

  return {
    projection: {
      protocol: "luca.inbox.projection.v1",
      projection_id: `mock-owner-inbox:${ownerPubkey}`,
      owner_pubkey: ownerPubkey,
      viewer_pubkey: ownerPubkey,
      category: "all",
      generated_at: MOCK_NATIVE_INBOX_GENERATED_AT,
      items: projectionItems,
      has_more: false,
    },
    presentation_items: presentationItems,
    sources: [
      {
        source: "conversation_membership",
        availability: authorizedConversations.length > 0 ? "ready" : "empty",
      },
      {
        source: "direct_messages",
        availability: directCount > 0 ? "ready" : "empty",
      },
      {
        source: "managed_agent_messages",
        availability: agentCount > 0 ? "ready" : "empty",
      },
      {
        source: "read_state",
        availability: "ready",
        diagnostic_code: "frontend_read_state_authority",
      },
    ],
  };
}

function getConfig(): E2eConfig | undefined {
  return window.__BUZZ_E2E__;
}

function getOnboardingLabNativeDiscovery(): NativeResidentDiscoveryOutcome | null {
  const preview = new URL(window.location.href).searchParams.get(
    "polyphonicOnboardingPreview",
  );
  if (!preview) return null;

  const hermes = ["default", "axiom", "bobby", "cortex"].map((name) => ({
    nativeType: "hermes" as const,
    nativeId: name,
    semanticId: `hermes:${name}`,
    bindingFingerprint: `sha256:onboarding-lab-hermes-${name}`,
    displayName: name,
    readiness: { status: "ready" as const },
    warnings: [],
    bindingPreview: {
      kind: "hermes" as const,
      schemaVersion: 1 as const,
      profileName: name,
      hermesHome: `/fixture/hermes/${name}`,
      executablePath: "hermes",
      runtimeVersion: "1.0.0",
    },
  }));
  const openclaw = ["main", "Anima", "iris", "flux"].map((name) => ({
    nativeType: "openclaw" as const,
    nativeId: name.toLowerCase(),
    semanticId: `openclaw:${name.toLowerCase()}`,
    bindingFingerprint: `sha256:onboarding-lab-openclaw-${name.toLowerCase()}`,
    displayName: name,
    readiness: { status: "ready" as const },
    warnings: [],
    bindingPreview: {
      kind: "openclaw" as const,
      schemaVersion: 1 as const,
      agentId: name.toLowerCase(),
      executablePath: "openclaw",
      runtimeVersion: "1.0.0",
      gatewayIdentity: "onboarding-lab",
      gatewayUrlRef: {
        provider: "native_store" as const,
        locator: `onboarding-lab-${name.toLowerCase()}`,
      },
    },
  }));

  return {
    runtimes: [
      { nativeType: "hermes", status: "available", candidates: hermes },
      { nativeType: "openclaw", status: "available", candidates: openclaw },
    ],
  };
}

function readStoredIdentityOverride(): TestIdentity | undefined {
  try {
    const rawValue = window.localStorage.getItem(
      E2E_IDENTITY_OVERRIDE_STORAGE_KEY,
    );
    if (!rawValue) {
      return undefined;
    }

    const parsed = JSON.parse(rawValue);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.privateKey !== "string" ||
      typeof parsed.pubkey !== "string" ||
      typeof parsed.username !== "string"
    ) {
      return undefined;
    }

    return {
      privateKey: parsed.privateKey,
      pubkey: parsed.pubkey,
      username: parsed.username,
    };
  } catch {
    return undefined;
  }
}

function writeStoredIdentityOverride(identity: TestIdentity) {
  window.localStorage.setItem(
    E2E_IDENTITY_OVERRIDE_STORAGE_KEY,
    JSON.stringify(identity),
  );
}

function importMockIdentity(nsec: string) {
  const decoded = decode(nsec.trim());
  if (decoded.type !== "nsec") {
    throw new Error("Invalid Nostr private key.");
  }

  const privateKey = bytesToHex(decoded.data);
  const pubkey = getPublicKey(decoded.data);
  const username = mockDisplayNames.get(pubkey) ?? "";
  const identity = {
    privateKey,
    pubkey,
    username,
  };
  writeStoredIdentityOverride(identity);
  if (!mockProfiles.has(pubkey)) {
    mockProfiles.set(pubkey, {
      pubkey,
      display_name: username || null,
      avatar_url: null,
      about: null,
      nip05_handle: null,
      owner_pubkey: null,
      // A non-empty username means this identity is registered in
      // mockDisplayNames — it has a real mock relay profile (kind:0).
      // A truly new identity (no username) has no event yet.
      has_profile_event: username.length > 0,
    });
  }

  return {
    pubkey,
    display_name: username,
  };
}

function isRelayMode(config: E2eConfig | undefined): boolean {
  return config?.mode === "relay";
}

function getRelayHttpUrl(config: E2eConfig | undefined): string {
  return config?.relayHttpUrl ?? DEFAULT_RELAY_HTTP_URL;
}

function getRelayWsUrl(config: E2eConfig | undefined): string {
  return config?.relayWsUrl ?? DEFAULT_RELAY_WS_URL;
}

function getIdentity(config: E2eConfig | undefined): TestIdentity | undefined {
  if (!isRelayMode(config)) {
    return undefined;
  }

  return config?.identity ?? DEFAULT_REAL_IDENTITY;
}

function getActiveIdentity(config: E2eConfig | undefined) {
  return readStoredIdentityOverride() ?? getIdentity(config);
}

function ensureMockProfile(config: E2eConfig | undefined): RawProfile {
  const pubkey = getMockMemberPubkey(config);
  const existing = mockProfiles.get(pubkey);
  if (existing) {
    return existing;
  }

  const displayName = getMockMemberDisplayName(config);
  const profile = {
    pubkey,
    display_name: displayName,
    avatar_url: null,
    about: null,
    nip05_handle: null,
    owner_pubkey: null,
    // Synthesised fallback: no kind:0 event exists on the relay for this
    // identity. Always false regardless of display name so the onboarding
    // gate cannot mistake a blank first-run identity for a returning user.
    has_profile_event: false,
  };
  mockProfiles.set(pubkey, profile);
  return profile;
}

function applyMockDisplayName(pubkey: string, displayName: string | null) {
  if (displayName) {
    mockDisplayNames.set(pubkey, displayName);
  } else {
    mockDisplayNames.delete(pubkey);
  }

  for (const channel of mockChannels) {
    for (const member of channel.members) {
      if (member.pubkey === pubkey) {
        member.display_name = displayName;
      }
    }
    syncMockChannel(channel);
  }
}

function getMockPresenceStatus(pubkey: string): PresenceStatus {
  return mockPresence.get(pubkey.toLowerCase()) ?? "offline";
}

function setMockPresenceStatus(pubkey: string, status: PresenceStatus) {
  mockPresence.set(pubkey.toLowerCase(), status);
}

function resolveHandler(handler: unknown): WsHandler {
  if (typeof handler === "function") {
    return handler as WsHandler;
  }

  if (
    typeof handler === "object" &&
    handler !== null &&
    "onmessage" in handler &&
    typeof handler.onmessage === "function"
  ) {
    return handler.onmessage as WsHandler;
  }

  throw new Error("Invalid websocket message handler.");
}

function sendWsText(handler: WsHandler, payload: unknown[]) {
  handler({
    type: "Text",
    data: JSON.stringify(payload),
  });
}

function sendWsClose(handler: WsHandler) {
  handler({
    type: "Close",
  });
}

function getChannelIdFromTags(tags: string[][]): string | undefined {
  return tags.find((tag) => tag[0] === "h")?.[1];
}

function getThreadReferenceFromTags(tags: string[][]) {
  const eventTags = tags.filter(
    (tag) => tag[0] === "e" && typeof tag[1] === "string",
  );

  if (eventTags.length === 0) {
    return {
      parentEventId: null,
      rootEventId: null,
    };
  }

  const rootTag = eventTags.find((tag) => tag[3] === "root");
  const replyTag =
    [...eventTags].reverse().find((tag) => tag[3] === "reply") ?? null;

  if (!replyTag) {
    return {
      parentEventId: null,
      rootEventId: null,
    };
  }

  return {
    parentEventId: replyTag[1] ?? null,
    rootEventId: rootTag?.[1] ?? replyTag[1] ?? null,
  };
}

/**
 * A reply broadcast to the channel timeline carries the exact tag
 * `["broadcast", "1"]` (NIP-CW §Top-level Classification).
 */
function isMockBroadcastReply(tags: string[][]): boolean {
  return tags.some((tag) => tag[0] === "broadcast" && tag[1] === "1");
}

/**
 * Mirror the relay's channel-window row set (buzz-db `thread.rs`, NIP-CW
 * §Top-level Classification): an event is a timeline row iff it has no reply
 * marker OR it is explicitly broadcast. Causal depth remains part of the
 * signed event, but it does not hide an ordinary timeline response.
 */
function isMockTopLevelRow(event: RelayEvent): boolean {
  const { rootEventId } = getThreadReferenceFromTags(event.tags);
  if (rootEventId === null) {
    return true;
  }
  return isMockBroadcastReply(event.tags);
}

function appendMentionTags(
  tags: string[][],
  mentionPubkeys: string[] | undefined,
  selfPubkey: string,
) {
  const selfLower = selfPubkey.toLowerCase();
  const seen = new Set<string>([selfLower]);
  for (const pk of mentionPubkeys ?? []) {
    const lower = pk.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    tags.push(["p", lower]);
  }
}

function buildTopLevelMessageTags(
  channelId: string,
  mentionPubkeys: string[] | undefined,
  selfPubkey: string,
) {
  const tags: string[][] = [["h", channelId]];
  appendMentionTags(tags, mentionPubkeys, selfPubkey);
  return tags;
}

function buildReplyMessageTags(
  channelId: string,
  authorPubkey: string,
  parentEventId: string,
  rootEventId: string,
  mentionPubkeys: string[] | undefined,
) {
  // Preserve the reply tag ordering that the desktop message hooks already
  // expect locally: author p, h, mention ps, then thread e-tags.
  const tags: string[][] = [
    ["p", authorPubkey],
    ["h", channelId],
  ];
  appendMentionTags(tags, mentionPubkeys, authorPubkey);

  if (parentEventId === rootEventId) {
    tags.push(["e", rootEventId, "", "reply"]);
    return tags;
  }

  tags.push(["e", rootEventId, "", "root"]);
  tags.push(["e", parentEventId, "", "reply"]);
  return tags;
}

function getMockMessageStore(channelId: string): RelayEvent[] {
  const existing = mockMessages.get(channelId);
  if (existing) {
    return existing;
  }

  const seeded: RelayEvent[] =
    channelId === "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50"
      ? [
          {
            id: "mock-general-welcome",
            pubkey: DEFAULT_MOCK_IDENTITY.pubkey,
            created_at: Math.floor(Date.now() / 1000) - 120,
            kind: 9,
            tags: [["h", channelId]],
            content: "Welcome to #general",
            sig: "mocksig".repeat(20).slice(0, 128),
          },
          // Alice authored — gives e2e specs a non-self profile pane to open
          // by clicking the second message-row's author button. Used by
          // tests/e2e/identity-archive.spec.ts to exercise the admin / OA /
          // none-of-the-above branches of the NIP-IA gate. Both seeds are
          // backdated (welcome at -120s, Alice at -60s) so user-sent messages
          // in other specs always land after both — preserving
          // `message-row.first()` = welcome and `.last()` = sent.
          {
            id: "mock-general-alice",
            pubkey: ALICE_PUBKEY,
            created_at: Math.floor(Date.now() / 1000) - 60,
            kind: 9,
            tags: [["h", channelId]],
            content: "Hey team — checking in.",
            sig: "mocksig".repeat(20).slice(0, 128),
          },
          // Reaction-target seed for the custom-emoji reaction guard. Real
          // 64-hex id so getReactionTargetId() accepts it as a reaction target
          // (the short-id seeds above can't be reacted to). Backdated after the
          // other seeds, so it stays at row index >= 2 and never displaces
          // first()=welcome / nth(1)=alice that other specs rely on.
          {
            id: REACTION_TARGET_EVENT_ID,
            pubkey: ALICE_PUBKEY,
            created_at: Math.floor(Date.now() / 1000) - 45,
            kind: 9,
            tags: [["h", channelId]],
            content: REACTION_TARGET_CONTENT,
            sig: "mocksig".repeat(20).slice(0, 128),
          },
          // System-message reaction target. A kind:40099 join event renders via
          // SystemMessageRow (testid `system-message-row`, NOT `message-row`),
          // so it never displaces the `message-row` index assertions other
          // specs rely on. Real 64-hex id so getReactionTargetId() accepts it
          // as a reaction target — this is the surface the original "react to a
          // system message" bug lived on. Backdated like the other seeds.
          {
            id: SYSTEM_REACTION_TARGET_EVENT_ID,
            pubkey: ALICE_PUBKEY,
            created_at: Math.floor(Date.now() / 1000) - 30,
            kind: KIND_SYSTEM_MESSAGE,
            tags: [["h", channelId]],
            content: JSON.stringify({
              type: "member_joined",
              actor: ALICE_PUBKEY,
              target: ALICE_PUBKEY,
            }),
            sig: "mocksig".repeat(20).slice(0, 128),
          },
        ]
      : channelId === "a27e1ee9-76a6-5bdf-a5d5-1d85610dad11"
        ? [
            {
              id: "mock-forum-release-thread",
              pubkey:
                "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
              created_at: Math.floor(Date.now() / 1000) - 90 * 60,
              kind: 45001,
              tags: [["h", channelId]],
              content: "Release checklist: async feedback thread.",
              sig: "mocksig".repeat(20).slice(0, 128),
            },
            {
              id: "mock-forum-release-reply",
              pubkey: ALICE_PUBKEY,
              created_at: Math.floor(Date.now() / 1000) - 80 * 60,
              kind: 45003,
              tags: buildReplyMessageTags(
                channelId,
                ALICE_PUBKEY,
                "mock-forum-release-thread",
                "mock-forum-release-thread",
                undefined,
              ),
              content: "Looks good to me. We should ship it.",
              sig: "mocksig".repeat(20).slice(0, 128),
            },
            // Filler replies so the thread overflows the panel viewport — the
            // deep-link target (mock-forum-release-deeplink) sits below the fold
            // at open, proving scrollIntoView lands an offscreen content-
            // visibility row. Named IDs above are untouched.
            ...Array.from({ length: 24 }, (_, index) => ({
              id:
                index === 23
                  ? "mock-forum-release-deeplink"
                  : `mock-forum-release-filler-${index}`,
              pubkey: ALICE_PUBKEY,
              created_at: Math.floor(Date.now() / 1000) - (79 - index) * 60,
              kind: 45003,
              tags: buildReplyMessageTags(
                channelId,
                ALICE_PUBKEY,
                "mock-forum-release-thread",
                "mock-forum-release-thread",
                undefined,
              ),
              content:
                index === 23
                  ? "Deep-link target: confirmed the rollout plan end to end."
                  : `Follow-up note #${index + 1} on the release checklist.`,
              sig: "mocksig".repeat(20).slice(0, 128),
            })),
          ]
        : channelId === "94a444a4-c0a3-5966-ab05-530c6ddc2301"
          ? [
              // Charlie is a `bot` member of #agents (see channel seed), so this
              // message renders with role="bot" — the surface whose avatar opens
              // a managed-agent profile panel / hover popover with active-turn
              // badges. #agents has no message-row index assertions, so seeding
              // here is safe for existing specs.
              {
                id: "mock-agents-charlie",
                pubkey: CHARLIE_PUBKEY,
                created_at: Math.floor(Date.now() / 1000) - 90,
                kind: 9,
                tags: [["h", channelId]],
                content: "Indexing the channel catalog now.",
                sig: "mocksig".repeat(20).slice(0, 128),
              },
              // Owned remote relay agent: declared-owned by the mock viewer,
              // present in the relay registry, but NOT locally managed. This
              // keeps the profile Runtime-tab owner gate honest.
              {
                id: "mock-agents-owned-relay-nadia",
                pubkey: OWNED_RELAY_AGENT_PUBKEY,
                created_at: Math.floor(Date.now() / 1000) - 85,
                kind: 9,
                tags: [["h", channelId]],
                content: "Indexing remotely for my owner.",
                sig: "mocksig".repeat(20).slice(0, 128),
              },
              // Seed one message per managed agent that is a member of #agents.
              // This lets e2e specs open the profile panel by clicking the
              // agent's avatar in a message-row (the same pattern as charlie).
              ...mockManagedAgents
                .filter((agent) =>
                  mockChannels
                    .find((ch) => ch.id === channelId)
                    ?.members.some((m) => m.pubkey === agent.pubkey),
                )
                .map((agent, index) => ({
                  id: `mock-agents-managed-${agent.pubkey.slice(0, 8)}`,
                  pubkey: agent.pubkey,
                  created_at: Math.floor(Date.now() / 1000) - 80 + index,
                  kind: 9 as const,
                  tags: [["h", channelId]],
                  content: `${agent.name} reporting in.`,
                  sig: "mocksig".repeat(20).slice(0, 128),
                })),
            ]
          : channelId === "feedf00d-0000-4000-8000-000000000007"
            ? (() => {
                const count = getConfig()?.mock?.deepHistoryMessageCount ?? 600;
                return Array.from({ length: count }, (_, index) => ({
                  id: `mock-deep-history-${index}`,
                  pubkey: index % 2 === 0 ? ALICE_PUBKEY : MOCK_IDENTITY_PUBKEY,
                  created_at:
                    Math.floor(Date.now() / 1000) - (count - index) * 60,
                  kind: 9,
                  tags: [["h", channelId]],
                  content:
                    count > 600
                      ? `Deep history message #${index}\n${"variable wrapped history ".repeat((index % 12) + 1)}`
                      : `Deep history message #${index}`,
                  sig: "mocksig".repeat(20).slice(0, 128),
                }));
              })()
            : [];

  mockMessages.set(channelId, seeded);
  return seeded;
}

function prependMockHistory(input: {
  channelName: string;
  count: number;
  startIndex?: number;
  lineCount?: number;
  createdAtStart?: number;
  emit?: boolean;
}) {
  const channel = mockChannels.find(
    (candidate) => candidate.name === input.channelName,
  );
  if (!channel) {
    throw new Error(`Unknown mock channel: ${input.channelName}`);
  }

  const store = getMockMessageStore(channel.id);
  const earliestCreatedAt = store.reduce(
    (earliest, event) => Math.min(earliest, event.created_at),
    Math.floor(Date.now() / 1000),
  );
  const createdAtStart =
    input.createdAtStart ?? earliestCreatedAt - input.count - 1;
  const startIndex = input.startIndex ?? 0;
  const lineCount = input.lineCount ?? 1;

  const events = Array.from({ length: input.count }, (_, offset) => {
    const index = startIndex + offset;
    const body = Array.from(
      { length: lineCount },
      (_unused, lineIndex) => `mock older ${index} line ${lineIndex + 1}`,
    ).join("\n");

    return createMockEvent(
      9,
      body,
      [["h", channel.id]],
      ALICE_PUBKEY,
      createdAtStart + offset,
      `mock-older-${channel.name}-${index}`.replace(/[^a-zA-Z0-9]/g, ""),
    );
  });

  store.unshift(...events);
  store.sort((left, right) => left.created_at - right.created_at);

  if (input.emit) {
    for (const event of events) {
      emitMockLiveEvent(channel.id, event);
    }
  }

  return events;
}

function emitMockHistory(
  socket: MockSocket,
  subId: string,
  channelId: string,
  filter: MockFilter,
) {
  const events = getMockMessageStore(channelId)
    .filter((event) => {
      if (filter.kinds && !filter.kinds.includes(event.kind)) {
        return false;
      }
      if (filter.since !== undefined && event.created_at < filter.since) {
        return false;
      }
      if (filter.until !== undefined && event.created_at > filter.until) {
        return false;
      }
      return true;
    })
    // Relay order is `created_at DESC, id ASC` — match it (both the WS history
    // page and the `get_channel_messages_before` keyset are backed by that one
    // order in production, so the mock must be self-consistent too, else a
    // same-second slice returned here won't line up with the keyset's tiebreak
    // and the dense-second escape hatch can't prove completeness). Bare `until`
    // still can't advance past a second denser than one page; the composite
    // keyset is the escape hatch.
    .sort(
      (left, right) =>
        right.created_at - left.created_at || left.id.localeCompare(right.id),
    )
    .slice(0, filter.limit ?? 50)
    .sort(
      (left, right) =>
        left.created_at - right.created_at || left.id.localeCompare(right.id),
    );

  const emit = () => {
    for (const event of events) {
      sendWsText(socket.handler, ["EVENT", subId, event]);
    }
    sendWsText(socket.handler, ["EOSE", subId]);
  };

  emit();
}

function emitMockLiveEvent(channelId: string, event: RelayEvent) {
  for (const socket of mockSockets.values()) {
    for (const [subId, subscription] of socket.subscriptions) {
      if (
        (subscription.channelId === channelId ||
          subscription.channelId === GLOBAL_MOCK_SUBSCRIPTION) &&
        (!subscription.kinds || subscription.kinds.includes(event.kind))
      ) {
        sendWsText(socket.handler, ["EVENT", subId, event]);
      }
    }
  }
}

function emitMockGlobalEvent(event: RelayEvent) {
  for (const socket of mockSockets.values()) {
    for (const [subId, subscription] of socket.subscriptions) {
      if (subscription.kinds && !subscription.kinds.includes(event.kind)) {
        continue;
      }
      sendWsText(socket.handler, ["EVENT", subId, event]);
    }
  }
}

function hasMockLiveSubscription(channelId: string, kind?: number) {
  for (const socket of mockSockets.values()) {
    for (const subscription of socket.subscriptions.values()) {
      if (
        (subscription.channelId === channelId ||
          subscription.channelId === GLOBAL_MOCK_SUBSCRIPTION) &&
        (kind === undefined ||
          !subscription.kinds ||
          subscription.kinds.includes(kind))
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * True iff a live REQ subscription is open with an `#p` filter containing
 * `ownerPubkey` and a `kinds` filter containing `kind`. Used to assert the
 * observer-archive reconciliation gate actually opens an owner-scoped live
 * filter (not just that `list_save_subscriptions` was called) once the
 * gate resolves.
 */
function hasMockOwnerKindSubscription(ownerPubkey: string, kind: number) {
  for (const socket of mockSockets.values()) {
    for (const subscription of socket.subscriptions.values()) {
      if (
        subscription.ownerPubkeys.includes(ownerPubkey) &&
        (subscription.kinds?.includes(kind) ?? false)
      ) {
        return true;
      }
    }
  }

  return false;
}

function recordMockMessage(channelId: string, event: RelayEvent) {
  const history = getMockMessageStore(channelId);
  history.push(event);

  const channel = mockChannels.find((candidate) => candidate.id === channelId);
  if (!channel) {
    return;
  }

  channel.last_message_at = new Date(event.created_at * 1_000).toISOString();
  touchMockChannel(channel);
}

function resetMockUserStatuses() {
  mockUserStatuses.length = 0;
}

// Mocked Rust-side pending deep-link queue (see desktop/src-tauri/src/deep_link.rs).
let mockPendingCommunityDeepLinks: Array<{
  id: string;
  kind: string;
  relayUrl: string;
  code: string | null;
  name: string | null;
}> = [];

function resetMockPendingCommunityDeepLinks(config: E2eConfig | null) {
  mockPendingCommunityDeepLinks = (
    config?.mock?.pendingCommunityDeepLinks ?? []
  ).map((pending) => ({
    ...pending,
    code: pending.code ?? null,
    name: pending.name ?? null,
  }));
}

function recordMockUserStatus(event: RelayEvent) {
  const dTag = event.tags.find((tag) => tag[0] === "d")?.[1];
  if (dTag) {
    const index = mockUserStatuses.findIndex(
      (stored) =>
        stored.pubkey.toLowerCase() === event.pubkey.toLowerCase() &&
        stored.tags.some((tag) => tag[0] === "d" && tag[1] === dTag),
    );
    if (index >= 0) {
      mockUserStatuses.splice(index, 1);
    }
  }

  mockUserStatuses.push(event);
}

function filterMockUserStatuses(filter: MockFilter) {
  const authors = filter.authors?.map((author) => author.toLowerCase());
  const dTags = filter["#d"];

  return mockUserStatuses
    .filter((event) => {
      if (authors && !authors.includes(event.pubkey.toLowerCase())) {
        return false;
      }
      if (
        dTags &&
        !event.tags.some((tag) => tag[0] === "d" && dTags.includes(tag[1]))
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.created_at - a.created_at);
}

function emitMockChannelMessage(
  channelId: string,
  content: string,
  parentEventId?: string | null,
  pubkey?: string,
  kind?: number,
  mentionPubkeys?: string[],
  extraTags?: string[][],
  createdAt?: number,
  id?: string,
) {
  const eventKind = kind ?? 9;
  if (!parentEventId) {
    const tags = buildTopLevelMessageTags(
      channelId,
      mentionPubkeys,
      pubkey ?? DEFAULT_MOCK_IDENTITY.pubkey,
    );
    if (extraTags) tags.push(...extraTags);
    const event = createMockEvent(
      eventKind,
      content,
      tags,
      pubkey,
      createdAt,
      id,
    );
    recordMockMessage(channelId, event);
    emitMockLiveEvent(channelId, event);
    return event;
  }

  const history = getMockMessageStore(channelId);
  const parentEvent =
    history.find((event) => event.id === parentEventId) ?? null;
  const parentThread = parentEvent
    ? getThreadReferenceFromTags(parentEvent.tags)
    : {
        parentEventId: null,
        rootEventId: null,
      };
  const rootEventId = parentThread.rootEventId ?? parentEventId;
  const authorPubkey = pubkey ?? DEFAULT_MOCK_IDENTITY.pubkey;
  const tags = buildReplyMessageTags(
    channelId,
    authorPubkey,
    parentEventId,
    rootEventId,
    mentionPubkeys,
  );
  if (extraTags) tags.push(...extraTags);
  const event = createMockEvent(
    eventKind,
    content,
    tags,
    authorPubkey,
    createdAt,
    id,
  );
  recordMockMessage(channelId, event);
  emitMockLiveEvent(channelId, event);
  return event;
}

function emitMockTypingIndicator(channelId: string, pubkey: string) {
  const event: RelayEvent = {
    id: crypto.randomUUID().replace(/-/g, ""),
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: 20002,
    tags: [["h", channelId]],
    content: "",
    sig: "mocksig".repeat(20).slice(0, 128),
  };

  emitMockLiveEvent(channelId, event);
  return event;
}

function toRawForumPost(
  event: RelayEvent,
  channelId: string,
  threadSummary: RawThreadSummary | null,
): RawForumPost {
  return {
    event_id: event.id,
    pubkey: event.pubkey,
    content: event.content,
    kind: event.kind,
    created_at: event.created_at,
    channel_id: channelId,
    tags: event.tags,
    thread_summary: threadSummary,
    reactions: null,
  };
}

function toRawForumReply(event: RelayEvent, channelId: string): RawForumReply {
  const thread = getThreadReferenceFromTags(event.tags);

  return {
    event_id: event.id,
    pubkey: event.pubkey,
    content: event.content,
    kind: event.kind,
    created_at: event.created_at,
    channel_id: channelId,
    tags: event.tags,
    parent_event_id: thread.parentEventId,
    root_event_id: thread.rootEventId,
    depth:
      thread.rootEventId && thread.parentEventId !== thread.rootEventId ? 2 : 1,
    broadcast: false,
    reactions: null,
  };
}

async function handleGetForumPosts(args: {
  channelId: string;
  limit?: number | null;
  before?: number | null;
}): Promise<RawForumPostsResponse> {
  const events = getMockMessageStore(args.channelId);
  const posts = events
    .filter((event) => event.kind === 45001)
    .filter((event) => (args.before ? event.created_at < args.before : true))
    .sort((left, right) => right.created_at - left.created_at)
    .slice(0, args.limit ?? 50)
    .map((event) => {
      const replies = events.filter((candidate) => {
        if (candidate.kind !== 45003) {
          return false;
        }

        const thread = getThreadReferenceFromTags(candidate.tags);
        return (thread.rootEventId ?? thread.parentEventId) === event.id;
      });

      return toRawForumPost(event, args.channelId, {
        reply_count: replies.length,
        descendant_count: replies.length,
        last_reply_at:
          replies.length > 0 ? replies[replies.length - 1].created_at : null,
        participants: [...new Set(replies.map((reply) => reply.pubkey))],
      });
    });

  return {
    messages: posts,
    next_cursor: null,
  };
}

async function handleGetForumThread(args: {
  channelId: string;
  eventId: string;
}): Promise<RawForumThreadResponse> {
  const events = getMockMessageStore(args.channelId);
  const root = events.find(
    (event) => event.id === args.eventId && event.kind === 45001,
  );
  if (!root) {
    throw new Error(`Mock forum thread not found: ${args.eventId}`);
  }

  const replies = events
    .filter((event) => event.kind === 45003)
    .filter((event) => {
      const thread = getThreadReferenceFromTags(event.tags);
      return (thread.rootEventId ?? thread.parentEventId) === root.id;
    })
    .sort((left, right) => left.created_at - right.created_at)
    .map((event) => toRawForumReply(event, args.channelId));

  return {
    root: toRawForumPost(root, args.channelId, {
      reply_count: replies.length,
      descendant_count: replies.length,
      last_reply_at:
        replies.length > 0 ? replies[replies.length - 1].created_at : null,
      participants: [...new Set(replies.map((reply) => reply.pubkey))],
    }),
    replies,
    total_replies: replies.length,
    next_cursor: null,
  };
}

type RawThreadCursor = {
  created_at: number;
  event_id: string;
};

type RawThreadRepliesResponse = {
  events: RelayEvent[];
  next_cursor: RawThreadCursor | null;
};

/**
 * Mirror of the desktop `get_thread_replies` command: return the full reply
 * subtree under a root, chronological (oldest first), excluding the root itself,
 * with gap-free `(created_at, event_id)` keyset paging.
 *
 * The event-id tiebreak is load-bearing — same-second replies must all page
 * through even when they cross a page boundary. This lets a Playwright spec
 * assert the paged union equals the whole subtree, matching the relay contract.
 */
async function handleGetThreadReplies(
  args: {
    rootEventId: string;
    channelId?: string | null;
    limit?: number | null;
    depthLimit?: number | null;
    cursor?: RawThreadCursor | null;
  },
  config: E2eConfig | undefined,
): Promise<RawThreadRepliesResponse> {
  const cap = Math.min(args.limit ?? 200, 500);
  const filter: MockFilter & Record<string, unknown> = {
    "#e": [args.rootEventId],
    depth_limit: args.depthLimit ?? 64,
    kinds: [...TIMELINE_KINDS],
    limit: cap,
  };
  if (args.channelId) {
    filter["#h"] = [args.channelId];
  }
  if (args.cursor) {
    filter.thread_cursor = args.cursor.created_at;
    filter.thread_cursor_id = args.cursor.event_id;
  }
  const identity = getIdentity(config);
  if (
    !isPGatedFilterAuthorized(
      filter,
      identity?.pubkey ?? getMockMemberPubkey(config),
    )
  ) {
    throw new Error(P_GATED_REJECTION_MESSAGE);
  }

  let subtree: RelayEvent[];
  if (!identity) {
    // Production `get_thread_replies` keys strictly on
    // `thread_metadata.root_event_id`. Mirror that contract here: an
    // intermediate reply is not itself a valid query root, even though the UI
    // may use it as a focused presentation head.
    const events = args.channelId
      ? getMockMessageStore(args.channelId)
      : Array.from(mockMessages.values()).flat();
    subtree = events.filter(
      (event) =>
        getThreadReferenceFromTags(event.tags).rootEventId === args.rootEventId,
    );
  } else {
    // Config mode: exercise the real bridge thread path over /query.
    const events = await relayQuery(config, [filter]);
    const nextCursor =
      events.length >= cap
        ? {
            created_at: events[events.length - 1].created_at,
            event_id: events[events.length - 1].id,
          }
        : null;
    return { events, next_cursor: nextCursor };
  }

  // Mock mode paging: sort by the composite key, then slice strictly after the
  // cursor so same-second ties can never be skipped across a page boundary.
  subtree.sort(
    (left, right) =>
      left.created_at - right.created_at || left.id.localeCompare(right.id),
  );
  let start = 0;
  if (args.cursor) {
    const cursor = args.cursor;
    start = subtree.findIndex(
      (event) =>
        event.created_at > cursor.created_at ||
        (event.created_at === cursor.created_at &&
          event.id.localeCompare(cursor.event_id) > 0),
    );
    if (start < 0) {
      start = subtree.length;
    }
  }
  const page = subtree.slice(start, start + cap);
  const nextCursor =
    page.length >= cap && start + cap < subtree.length
      ? {
          created_at: page[page.length - 1].created_at,
          event_id: page[page.length - 1].id,
        }
      : null;
  const delayMs = config?.mock?.threadRepliesDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  return { events: page, next_cursor: nextCursor };
}

const TIMELINE_KINDS = new Set([
  9,
  40002,
  40008,
  40099,
  43001,
  43002,
  43003,
  43004,
  43005,
  43006,
  KIND_HUDDLE_STARTED,
]);

const KIND_GIFT_WRAP = 1059;
const P_GATED_KINDS = new Set([
  KIND_AGENT_OBSERVER_FRAME,
  KIND_MEMBER_ADDED_NOTIFICATION,
  KIND_MEMBER_REMOVED_NOTIFICATION,
  KIND_GIFT_WRAP,
  KIND_DM_VISIBILITY,
]);
const P_GATED_REJECTION_MESSAGE =
  "restricted: p-gated kinds require #p tag matching your pubkey";

function filterKinds(filter: { kinds?: unknown }): number[] | undefined {
  return Array.isArray(filter.kinds)
    ? filter.kinds.filter((kind): kind is number => typeof kind === "number")
    : undefined;
}

function filterCanMatchPGated(filter: { kinds?: unknown }) {
  const kinds = filterKinds(filter);
  return !kinds || kinds.some((kind) => P_GATED_KINDS.has(kind));
}

function filterHasOwnPTag(filter: { "#p"?: unknown }, pubkey: string) {
  const values = filter["#p"];
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.every((value) => value === pubkey)
  );
}

function isPGatedFilterAuthorized(
  filter: { "#p"?: unknown; ids?: unknown; kinds?: unknown },
  pubkey: string,
) {
  if (!filterCanMatchPGated(filter)) {
    return true;
  }

  const kinds = filterKinds(filter);
  const ids = filter.ids;
  const explicitlyDmVisibility = kinds?.includes(KIND_DM_VISIBILITY);
  if (!explicitlyDmVisibility && Array.isArray(ids) && ids.length > 0) {
    return true;
  }

  return filterHasOwnPTag(filter, pubkey);
}

type RawChannelMessagesPageResponse = {
  events: RelayEvent[];
  next_cursor: RawThreadCursor | null;
};

/**
 * Mirror of the desktop `get_channel_messages_before` command: return one
 * keyset page of *top-level* channel history strictly older than a composite
 * `(before, before_id)` cursor, newest first (relay order `created_at DESC,
 * id ASC`).
 *
 * This is the dense-second escape hatch — the id tiebreak is load-bearing so a
 * single `created_at` second denser than one WS page can still be paged
 * through: within a tied second the relay advances via `id > before_id`. Lets a
 * Playwright spec assert the keyset union reaches every top-level message even
 * when a second holds more than one page.
 */
async function handleGetChannelMessagesBefore(
  args: {
    channelId: string;
    before: number;
    beforeId?: string | null;
    limit?: number | null;
  },
  config: E2eConfig | undefined,
): Promise<RawChannelMessagesPageResponse> {
  const cap = Math.min(args.limit ?? 200, 500);
  const identity = getIdentity(config);

  let events: RelayEvent[];
  if (!identity) {
    // Mock store: top-level timeline events for this channel.
    events = getMockMessageStore(args.channelId).filter((event) => {
      if (!TIMELINE_KINDS.has(event.kind)) {
        return false;
      }
      return isMockTopLevelRow(event);
    });
  } else {
    // Config mode: exercise the real bridge keyset over /query.
    const filter: Record<string, unknown> = {
      "#h": [args.channelId],
      kinds: [...TIMELINE_KINDS],
      until: args.before,
      limit: cap,
    };
    if (args.beforeId) {
      filter.before_id = args.beforeId;
    }
    const page = await relayQuery(config, [filter]);
    const nextCursor =
      page.length >= cap
        ? {
            created_at: page[page.length - 1].created_at,
            event_id: page[page.length - 1].id,
          }
        : null;
    return { events: page, next_cursor: nextCursor };
  }

  // Mock mode paging: relay order (created_at DESC, id ASC), then take the
  // slice strictly older than the composite cursor. Strictly-older means
  // `created_at < before OR (created_at === before AND id > before_id)` — the
  // id tiebreak walks *forward* through a tied second under ASC id order.
  events.sort(
    (left, right) =>
      right.created_at - left.created_at || left.id.localeCompare(right.id),
  );
  const before = args.before;
  const beforeId = args.beforeId ?? null;
  const older = events.filter((event) => {
    if (event.created_at < before) {
      return true;
    }
    if (event.created_at === before && beforeId !== null) {
      return event.id.localeCompare(beforeId) > 0;
    }
    return false;
  });
  const page = older.slice(0, cap);
  const nextCursor =
    page.length >= cap
      ? {
          created_at: page[page.length - 1].created_at,
          event_id: page[page.length - 1].id,
        }
      : null;

  return { events: page, next_cursor: nextCursor };
}

function getEventTargets(event: RelayEvent) {
  return event.tags.flatMap((tag) =>
    tag[0] === "e" && typeof tag[1] === "string" ? [tag[1]] : [],
  );
}

function buildMockChannelWindowAux(
  events: RelayEvent[],
  rows: RelayEvent[],
): RelayEvent[] {
  const collectHop = (kinds: Set<number>, targetIds: Set<string>) =>
    events.filter(
      (event) =>
        kinds.has(event.kind) &&
        getEventTargets(event).some((target) => targetIds.has(target)),
    );

  const firstHop = collectHop(
    CHANNEL_WINDOW_AUX_KINDS,
    new Set(rows.map((row) => row.id)),
  );
  const secondHop = collectHop(
    CHANNEL_WINDOW_AUX_DELETION_KINDS,
    new Set(firstHop.map((event) => event.id)),
  );
  const byId = new Map(firstHop.map((event) => [event.id, event]));
  for (const event of secondHop) byId.set(event.id, event);
  return [...byId.values()];
}

function buildMockChannelThreadSummary(
  channelId: string,
  root: RelayEvent,
  events: RelayEvent[],
): RelayEvent | null {
  const replies = events.filter((event) => {
    const thread = getThreadReferenceFromTags(event.tags);
    return thread.rootEventId === root.id;
  });
  if (replies.length === 0) return null;

  const directReplies = replies.filter(
    (event) => getThreadReferenceFromTags(event.tags).parentEventId === root.id,
  );
  const participants = [
    ...new Set(
      replies
        .sort(
          (left, right) =>
            right.created_at - left.created_at ||
            left.id.localeCompare(right.id),
        )
        .map((event) => event.pubkey),
    ),
  ].slice(0, 10);
  const lastReplyAt = Math.max(...replies.map((event) => event.created_at));
  return {
    id: `mock-window-summary-${root.id}`,
    pubkey: DEFAULT_MOCK_IDENTITY.pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: KIND_CHANNEL_THREAD_SUMMARY,
    tags: [
      ["e", root.id],
      ["d", root.id],
      ["h", channelId],
    ],
    content: JSON.stringify({
      reply_count: directReplies.length,
      descendant_count: replies.length,
      last_reply_at: lastReplyAt,
      participants,
    }),
    sig: "mocksig".repeat(20).slice(0, 128),
  };
}

/**
 * Build the single kind-39006 bounds event a channel window response must carry.
 * The `d` tag key must match `expectedBoundsKey` in channelWindowResponse.ts:
 * `<channel>:head` at the frontier, else `<channel>:<created_at>:<event_id>` of
 * the request cursor (lower-cased). `has_more`/`next_cursor` must agree — the
 * parser rejects a bounds event where they disagree.
 */
function buildMockChannelWindowBounds(
  args: {
    channelId: string;
    cursor?: { created_at: number; event_id: string } | null;
  },
  hasMore: boolean,
  nextCursor: { created_at: number; id: string } | null,
): RelayEvent {
  const suffix = args.cursor
    ? `${args.cursor.created_at}:${args.cursor.event_id.toLowerCase()}`
    : "head";
  const boundsKey = `${args.channelId.toLowerCase()}:${suffix}`;
  return {
    id: `mock-window-bounds-${boundsKey}`,
    pubkey: DEFAULT_MOCK_IDENTITY.pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: KIND_CHANNEL_WINDOW_BOUNDS,
    tags: [["d", boundsKey]],
    content: JSON.stringify({ has_more: hasMore, next_cursor: nextCursor }),
    sig: "mocksig".repeat(20).slice(0, 128),
  };
}

/**
 * one server-assembled channel window over the `/query` bridge. Emits the flat
 * event array the relay assembles — top-level rows (newest first), then the aux
 * closure, then relay-signed `39005` summaries and exactly one `39006` bounds
 * event carrying `has_more` + `next_cursor`. The client derives its cursor and
 * exhaustion solely from `39006`, never from the rows, so this handler returns
 * the raw array unchanged.
 *
 * This is the window read-model surface the overhaul introduced; without it the
 * relay-mode bridge has no handler and the timeline renders empty.
 */
async function handleGetChannelWindow(
  args: {
    channelId: string;
    limitRows?: number | null;
    cursor?: { created_at: number; event_id: string } | null;
  },
  config: E2eConfig | undefined,
): Promise<RelayEvent[]> {
  const execute = async () => {
    const cap = Math.min(args.limitRows ?? 50, 200);
    const identity = getIdentity(config);

    if (!identity) {
      // Mock store: server-assembled channel window over the mock event store,
      // mirroring the relay path's shape so callers (parseChannelWindowResponse)
      // parse both modes identically. Top-level timeline rows in relay order,
      // then exactly one kind-39006 bounds event.
      const events = getMockMessageStore(args.channelId);
      const candidates = events
        .filter(
          (event) => TIMELINE_KINDS.has(event.kind) && isMockTopLevelRow(event),
        )
        .sort(
          (left, right) =>
            right.created_at - left.created_at ||
            left.id.localeCompare(right.id),
        );
      // Honor the composite (until, before_id) cursor exactly like the relay's
      // keyset: keep only rows strictly older than the cursor under the
      // (created_at DESC, id ASC) order — older created_at, or the same second
      // with a strictly greater id.
      const cursor = args.cursor;
      const afterCursor = cursor
        ? candidates.filter(
            (event) =>
              event.created_at < cursor.created_at ||
              (event.created_at === cursor.created_at &&
                event.id > cursor.event_id),
          )
        : candidates;
      const rows = afterCursor.slice(0, cap);
      // Exhaustion probe mirrors the relay's limit+1: more rows past the cursor
      // than the page cap means another page exists. next_cursor is the last
      // retained row.
      const hasMore = afterCursor.length > cap;
      const lastRow = rows[rows.length - 1];
      const nextCursor =
        hasMore && lastRow
          ? { created_at: lastRow.created_at, id: lastRow.id }
          : null;
      const aux = buildMockChannelWindowAux(events, rows);
      const summaries = rows.flatMap((row) => {
        const summary = buildMockChannelThreadSummary(
          args.channelId,
          row,
          events,
        );
        return summary ? [summary] : [];
      });
      return [
        ...rows,
        ...aux,
        ...summaries,
        buildMockChannelWindowBounds(args, hasMore, nextCursor),
      ];
    }

    // Relay mode: mirror build_channel_window_filter exactly — top-level dispatch
    // with summaries + aux, composite (until, before_id) cursor (both or neither).
    const filter: Record<string, unknown> = {
      "#h": [args.channelId],
      kinds: [...TIMELINE_KINDS],
      limit: cap,
      top_level: true,
      include_summaries: true,
      include_aux: true,
    };
    if (args.cursor) {
      filter.until = args.cursor.created_at;
      filter.before_id = args.cursor.event_id;
    }
    return relayQuery(config, [filter]);
  };

  if (!args.cursor) {
    const result = await execute();
    if (holdInitialChannelWindow && config?.mode === "mock") {
      window.__BUZZ_E2E_INITIAL_CHANNEL_WINDOWS_PENDING__?.push(args.channelId);
      await new Promise<void>((resolve) => {
        deferredInitialChannelWindows.push(resolve);
      });
    }
    return result;
  }

  const probe = window as unknown as {
    __CHANNEL_WINDOW_FETCH_COUNT__?: number;
    __CHANNEL_WINDOW_INFLIGHT__?: number;
    __CHANNEL_WINDOW_INFLIGHT_PEAK__?: number;
  };
  probe.__CHANNEL_WINDOW_FETCH_COUNT__ =
    (probe.__CHANNEL_WINDOW_FETCH_COUNT__ ?? 0) + 1;

  const delayMs = getConfig()?.mock?.channelWindowDelayMs ?? 0;
  if (delayMs <= 0) {
    return execute();
  }

  probe.__CHANNEL_WINDOW_INFLIGHT__ =
    (probe.__CHANNEL_WINDOW_INFLIGHT__ ?? 0) + 1;
  probe.__CHANNEL_WINDOW_INFLIGHT_PEAK__ = Math.max(
    probe.__CHANNEL_WINDOW_INFLIGHT_PEAK__ ?? 0,
    probe.__CHANNEL_WINDOW_INFLIGHT__,
  );
  await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  try {
    return await execute();
  } finally {
    probe.__CHANNEL_WINDOW_INFLIGHT__ =
      (probe.__CHANNEL_WINDOW_INFLIGHT__ ?? 1) - 1;
  }
}

function getMockUserNotes(pubkey: string): RawUserNote[] {
  const now = Math.floor(Date.now() / 1000);

  if (pubkey === DEFAULT_MOCK_IDENTITY.pubkey) {
    // Two named notes plus generated filler so the Pulse feed overflows the
    // viewport — required to exercise windowed scroll + sticky-composer offset.
    const named: RawUserNote[] = [
      {
        id: "mock-note-launch",
        pubkey,
        created_at: now - 20 * 60,
        content: "Shipped the new desktop sidebar polish today.",
        tags: [],
      },
      {
        id: "mock-note-forum",
        pubkey,
        created_at: now - 3 * 60 * 60,
        content: "Forum threads feel like the right home for slower decisions.",
        tags: [],
      },
    ];
    const filler: RawUserNote[] = Array.from({ length: 28 }, (_, index) => ({
      id: `mock-note-filler-${index}`,
      pubkey,
      created_at: now - (4 + index) * 60 * 60,
      content: `Pulse update #${index + 1}: tracking virtualization rollout across desktop surfaces.`,
      tags: [],
    }));
    return [...named, ...filler];
  }

  if (pubkey === ALICE_PUBKEY) {
    return [
      {
        id: "mock-alice-note-release",
        pubkey,
        created_at: now - 45 * 60,
        content: "Release checklist is ready for async feedback.",
        tags: [],
      },
      {
        id: "mock-alice-note-design",
        pubkey,
        created_at: now - 5 * 60 * 60,
        content: "Trying a lighter forum layout for longer-form notes.",
        tags: [],
      },
    ];
  }

  return [];
}

async function handleGetUserNotes(
  args: {
    pubkey: string;
    limit?: number | null;
    before?: number | null;
    beforeId?: string | null;
  },
  config: E2eConfig | undefined,
): Promise<RawUserNotesResponse> {
  const identity = getIdentity(config);
  if (!identity) {
    const notes = getMockUserNotes(args.pubkey)
      .filter((note) => (args.before ? note.created_at < args.before : true))
      .sort((left, right) => right.created_at - left.created_at)
      .slice(0, args.limit ?? 50);

    return {
      notes,
      next_cursor: null,
    };
  }

  // Query kind:1 notes for the user
  const limit = args.limit ?? 50;
  const filter: Record<string, unknown> = {
    kinds: [1],
    authors: [args.pubkey],
    limit,
  };
  if (args.before !== undefined && args.before !== null) {
    filter.until = args.before;
  }
  const events = await relayQuery(config, [filter]);
  const notes = events.map((ev) => ({
    id: ev.id,
    pubkey: ev.pubkey,
    content: ev.content,
    created_at: ev.created_at,
    tags: ev.tags,
  }));
  return { notes, next_cursor: null };
}

async function handleGetGlobalNotes(
  args: { limit?: number | null; before?: number | null } | null,
  config: E2eConfig | undefined,
): Promise<RawUserNotesResponse> {
  const notes = [
    ...getMockUserNotes(DEFAULT_MOCK_IDENTITY.pubkey),
    ...getMockUserNotes(ALICE_PUBKEY),
  ]
    .filter((note) => (args?.before ? note.created_at < args.before : true))
    .sort((left, right) => right.created_at - left.created_at)
    .slice(0, args?.limit ?? 50);

  if (!getIdentity(config)) {
    return { notes, next_cursor: null };
  }

  const events = await relayQuery(config, [
    { kinds: [1], limit: args?.limit ?? 50, until: args?.before ?? undefined },
  ]);
  return {
    notes: events.map((ev) => ({
      id: ev.id,
      pubkey: ev.pubkey,
      content: ev.content,
      created_at: ev.created_at,
      tags: ev.tags,
    })),
    next_cursor: null,
  };
}

function handleGetNotesTimeline(args: {
  pubkeys?: string[];
  limitPerUser?: number | null;
}) {
  const pubkeys = args.pubkeys ?? [];
  const limitPerUser = args.limitPerUser ?? 10;
  const notes = pubkeys
    .flatMap((pubkey) => getMockUserNotes(pubkey).slice(0, limitPerUser))
    .sort((left, right) => right.created_at - left.created_at);
  return { notes, next_cursor: null };
}

function handleGetNote(args: { noteId?: string }) {
  const noteId = args.noteId;
  return (
    [
      ...getMockUserNotes(DEFAULT_MOCK_IDENTITY.pubkey),
      ...getMockUserNotes(ALICE_PUBKEY),
    ].find((note) => note.id === noteId) ?? null
  );
}

function handleGetNoteReactions() {
  return [];
}

function handleGetLikedNotes(): RawUserNotesResponse {
  return { notes: [], next_cursor: null };
}

// A random 64-hex event id, matching the shape of real Nostr event ids
// (sha256 → 64 hex). Most mock events use the 32-hex `createMockEvent` default,
// but kind:7 reactions need a real 64-hex id: the timeline's deletion path only
// accepts 64-hex `e` tags (getDeletionTargets in formatTimelineMessages.ts), so
// a kind:5 targeting a 32-hex reaction id would be silently ignored and the
// reaction pill would never clear on toggle-off.
// --- Mock projects (NIP-34 repo announcements + git activity) ---
// Deterministic fixtures so the Projects view (cards, stat pills, and the
// contribution heatmap) renders with data in screenshots and e2e specs.

const MOCK_PROJECT_SEEDS = [
  {
    dtag: "buzz",
    name: "buzz",
    description:
      "Relay, desktop, and mobile clients for the Buzz community platform.",
    owner: MOCK_IDENTITY_PUBKEY,
    contributors: [ALICE_PUBKEY, BOB_PUBKEY, CHARLIE_PUBKEY],
    activityLevel: 4,
  },
  {
    dtag: "relay-tools",
    name: "relay-tools",
    description: "Operator tooling and admin CLI for relay deployments.",
    owner: ALICE_PUBKEY,
    contributors: [MOCK_IDENTITY_PUBKEY, BOB_PUBKEY],
    activityLevel: 2,
  },
  {
    dtag: "design-system",
    name: "design-system",
    description: "Shared UI tokens, typography ramps, and component library.",
    owner: BOB_PUBKEY,
    contributors: [ALICE_PUBKEY],
    activityLevel: 1,
  },
] as const;

const MOCK_PROJECT_SUBJECTS = [
  "Fix reconnect backoff jitter",
  "Polish overview cards",
  "Add contribution heatmap",
  "Refactor filter matching",
  "Speed up event dedup",
  "Handle empty clone URLs",
  "Update onboarding copy",
  "Tighten p-gate checks",
];

const MOCK_PROJECT_KINDS = new Set<number>([
  KIND_REPO_ANNOUNCEMENT,
  KIND_REPO_STATE,
  KIND_GIT_PATCH,
  KIND_GIT_PULL_REQUEST,
  KIND_GIT_PR_UPDATE,
  KIND_GIT_ISSUE,
  KIND_GIT_STATUS_OPEN,
  KIND_GIT_STATUS_MERGED,
  KIND_GIT_STATUS_CLOSED,
  KIND_GIT_STATUS_DRAFT,
]);

function mulberry32(seed: number) {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let mockProjectEventStore: RelayEvent[] | null = null;
const MOCK_PROJECT_BRANCHES_KEY = "buzz-e2e-project-branches";

function readMockProjectBranches(): Record<string, Record<string, string>> {
  try {
    return JSON.parse(
      window.sessionStorage.getItem(MOCK_PROJECT_BRANCHES_KEY) ?? "{}",
    );
  } catch {
    return {};
  }
}

function writeMockProjectBranch(
  dtag: string,
  branch: string,
  commit: string | null,
) {
  const projects = readMockProjectBranches();
  const branches = { ...(projects[dtag] ?? {}) };
  if (commit) {
    branches[branch] = commit;
  } else {
    delete branches[branch];
  }
  projects[dtag] = branches;
  window.sessionStorage.setItem(
    MOCK_PROJECT_BRANCHES_KEY,
    JSON.stringify(projects),
  );
}

function buildMockProjectEvents(): RelayEvent[] {
  const events: RelayEvent[] = [];
  const daySeconds = 86_400;
  const now = Math.floor(Date.now() / 1000);
  const historyDays = 26 * 7;

  for (const [projectIndex, seed] of MOCK_PROJECT_SEEDS.entries()) {
    const owner =
      projectIndex === 0
        ? (window.__BUZZ_E2E_PROJECT_OWNER_OVERRIDE__ ?? seed.owner)
        : seed.owner;
    const repoAddress = `${KIND_REPO_ANNOUNCEMENT}:${owner}:${seed.dtag}`;
    const authors = [seed.owner, ...seed.contributors];
    const random = mulberry32(projectIndex + 1);

    events.push(
      createMockEvent(
        KIND_REPO_ANNOUNCEMENT,
        seed.description,
        [
          ["d", seed.dtag],
          ["name", seed.name],
          ["description", seed.description],
          ["clone", `https://relay.example.com/git/${owner}/${seed.dtag}`],
          ...seed.contributors.map((pubkey) => ["p", pubkey]),
        ],
        owner,
        now - (historyDays + 30 + projectIndex) * daySeconds,
        `mock-project-${seed.dtag}`.replace(/[^a-zA-Z0-9]/g, ""),
      ),
    );
    events.push(
      createMockEvent(
        KIND_REPO_STATE,
        "",
        [
          ["d", seed.dtag],
          [
            "HEAD",
            `ref: refs/heads/${
              projectIndex === 0
                ? (getConfig()?.mock?.projectHeadBranch ?? "main")
                : "main"
            }`,
          ],
          ["refs/heads/main", "0123456789abcdef0123456789abcdef01234567"],
          ["refs/tags/v1.0.0", "0123456789abcdef0123456789abcdef01234567"],
          ...Object.entries(readMockProjectBranches()[seed.dtag] ?? {}).map(
            ([branch, commit]) => [`refs/heads/${branch}`, commit],
          ),
        ],
        getConfig()?.mock?.relaySelf ?? owner,
        now - projectIndex,
        `mock-repo-state-${seed.dtag}`.replace(/[^a-zA-Z0-9]/g, ""),
      ),
    );

    for (let dayOffset = historyDays; dayOffset >= 0; dayOffset -= 1) {
      // Roughly half the days are quiet; busy days scale with activityLevel.
      if (random() < 0.5) continue;
      const dayEventCount = 1 + Math.floor(random() * seed.activityLevel);

      for (let index = 0; index < dayEventCount; index += 1) {
        const createdAt =
          now - dayOffset * daySeconds - Math.floor(random() * 10) * 3_600;
        const author = authors[Math.floor(random() * authors.length)];
        const subject =
          MOCK_PROJECT_SUBJECTS[
            Math.floor(random() * MOCK_PROJECT_SUBJECTS.length)
          ];
        const commitHash = `${seed.dtag}${dayOffset}x${index}`
          .padEnd(40, "0")
          .slice(0, 40);
        const roll = random();
        const kind =
          roll < 0.7
            ? KIND_GIT_PATCH
            : roll < 0.85
              ? KIND_GIT_PULL_REQUEST
              : KIND_GIT_ISSUE;
        const tags = [
          ["a", repoAddress],
          ["subject", subject],
          ...(kind === KIND_GIT_ISSUE ? [] : [["c", commitHash]]),
          ...(kind === KIND_GIT_PULL_REQUEST
            ? [
                ["branch-name", `feature/mock-${dayOffset}-${index}`],
                [
                  "clone",
                  `https://relay.example.com/git/${owner}/${seed.dtag}`,
                ],
              ]
            : []),
        ];

        events.push(createMockEvent(kind, subject, tags, author, createdAt));
      }
    }
  }

  return events;
}

function getMockProjectEventStore(): RelayEvent[] {
  mockProjectEventStore ??= buildMockProjectEvents();
  return mockProjectEventStore;
}

/** Project-scoped publishes (PR/issue comments, NIP-34 status events) carry
 * a repo-address `a` tag instead of a channel `h` tag — store them with the
 * seeded project events so refetches see them. */
function isMockProjectScopedEvent(event: RelayEvent): boolean {
  const hasRepoAddressTag = event.tags.some(
    (tag) => tag[0] === "a" && (tag[1] ?? "").startsWith("30617:"),
  );
  return (
    hasRepoAddressTag &&
    (event.kind === 1 || MOCK_PROJECT_KINDS.has(event.kind))
  );
}

function filterMockProjectEvents(filter: MockFilter): RelayEvent[] {
  const authors = filter.authors?.map((author) => author.toLowerCase());
  return getMockProjectEventStore()
    .filter((event) => {
      if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
      if (authors && !authors.includes(event.pubkey.toLowerCase())) {
        return false;
      }
      if (
        filter["#d"] &&
        !event.tags.some(
          (tag) => tag[0] === "d" && filter["#d"]?.includes(tag[1]),
        )
      ) {
        return false;
      }
      if (
        filter["#a"] &&
        !event.tags.some(
          (tag) => tag[0] === "a" && filter["#a"]?.includes(tag[1]),
        )
      ) {
        return false;
      }
      return true;
    })
    .sort((left, right) => right.created_at - left.created_at)
    .slice(0, filter.limit ?? 500);
}

function mockEventId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Secrets for the design-lab residents, keyed by the pubkey they derive.
 *
 * Most mock events carry `"mocksig"` padding, which is fine for surfaces that
 * never look at a signature. The provenance surface does look — it verifies
 * every record against its own key — so the lab residents sign for real and
 * their rows can reach the verified state instead of only the unverifiable
 * one. Test-only key material for a scene that never leaves the machine.
 */
const LAB_RESIDENT_SECRETS: Record<string, string> = {
  "4fb94373fb5cfb7fe322d95a48d8cc4c4bb04a990cf43d4f38b895a52635d5bb":
    "1c9e5f30a84b27d6e05f3c91ab74d2086f1e5a3c9b28d740e6c51f83a29b0d74",
  ad43e47d062c00612509b09043167cc56d9cdadd51caabb65a870ff2263a33b6:
    "2d7a418c05e93b6741af28d095c3e61bf802a95d34e17c68b0d259a34f1e8c62",
  "9d4eb92dbcddf38c48821ae1e79e4bdb7e4f5bce3bde189835b0e78b593195cc":
    "3f1b6d92c47e80a531d9f2c68b04e7a15c39d840e26b7f19a5c08d3b62e49f10",
};

function createMockEvent(
  kind: number,
  content: string,
  tags: string[][],
  pubkey = DEFAULT_MOCK_IDENTITY.pubkey,
  createdAt = Math.floor(Date.now() / 1000),
  id?: string,
): RelayEvent {
  const secret = LAB_RESIDENT_SECRETS[pubkey.toLowerCase()];

  // An explicit id is a pin some other scene depends on; signing would compute
  // a different one, so pinned events keep the placeholder signature.
  if (secret && id === undefined) {
    return finalizeEvent(
      { content, created_at: createdAt, kind, tags },
      hexToBytes(secret),
    ) as RelayEvent;
  }

  return {
    id: id ?? crypto.randomUUID().replace(/-/g, ""),
    pubkey,
    created_at: createdAt,
    kind,
    tags,
    content,
    sig: "mocksig".repeat(20).slice(0, 128),
  };
}

async function signWithIdentity(
  identity: TestIdentity,
  template: {
    kind: number;
    content: string;
    createdAt?: number;
    tags: string[][];
  },
) {
  const secretKey = hexToBytes(identity.privateKey);

  return finalizeEvent(
    {
      kind: template.kind,
      content: template.content,
      tags: template.tags,
      created_at: template.createdAt ?? Math.floor(Date.now() / 1000),
    },
    secretKey,
  );
}

async function assertOk(response: Response) {
  if (response.ok) {
    return;
  }

  const body = await response.text();
  throw new Error(body || `Request failed with ${response.status}`);
}

function getRelayIdentity(config: E2eConfig | undefined): TestIdentity {
  const identity = getIdentity(config);
  if (!identity) {
    throw new Error("Relay identity required.");
  }

  return identity;
}

async function relayJsonRequest<T>(
  config: E2eConfig | undefined,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const identity = getRelayIdentity(config);
  const headers = new Headers(init.headers);

  headers.set("X-Pubkey", identity.pubkey);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(`${getRelayHttpUrl(config)}${path}`, {
    ...init,
    headers,
  });
  await assertOk(response);
  return response.json() as Promise<T>;
}

/**
 * Query the relay via POST /query (pure Nostr HTTP bridge).
 * Returns an array of raw Nostr events matching the filters.
 */
async function relayQuery(
  config: E2eConfig | undefined,
  filters: Array<Record<string, unknown>>,
): Promise<RelayEvent[]> {
  const identity = getRelayIdentity(config);
  if (
    !filters.every((filter) =>
      isPGatedFilterAuthorized(filter, identity.pubkey),
    )
  ) {
    throw new Error(P_GATED_REJECTION_MESSAGE);
  }

  const response = await fetch(`${getRelayHttpUrl(config)}/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Pubkey": identity.pubkey,
    },
    body: JSON.stringify(filters),
  });
  await assertOk(response);
  return response.json() as Promise<RelayEvent[]>;
}

async function submitSignedEvent(
  config: E2eConfig | undefined,
  template: { kind: number; content: string; tags: string[][] },
): Promise<{ event_id: string; accepted: boolean; message: string }> {
  const identity = getRelayIdentity(config);
  const signed = await signWithIdentity(identity, template);
  return relayJsonRequest(config, "/events", {
    method: "POST",
    body: JSON.stringify(signed),
  });
}

async function handleGetChannels(config: E2eConfig | undefined) {
  const channelsReadDelayMs = config?.mock?.channelsReadDelayMs ?? 0;
  if (channelsReadDelayMs > 0) {
    await new Promise((resolve) =>
      window.setTimeout(resolve, channelsReadDelayMs),
    );
  }

  const channelsReadError = config?.mock?.channelsReadError;
  if (channelsReadError) {
    throw new Error(channelsReadError);
  }

  const identity = getIdentity(config);
  if (!identity) {
    return listMockChannels(config);
  }

  // Pure Nostr: query kind:39002 (membership) for our pubkey, extract channel
  // UUIDs from d-tags, then query kind:39000 (metadata) for those channels.
  const memberEvents = await relayQuery(config, [
    { kinds: [39002], "#p": [identity.pubkey], limit: 1000 },
  ]);

  const channelIds = [
    ...new Set(
      memberEvents.flatMap((ev) =>
        (ev.tags ?? [])
          .filter((t: string[]) => t[0] === "d")
          .map((t: string[]) => t[1]),
      ),
    ),
  ];

  // Also fetch ALL open channel metadata (for channel browser — shows joinable channels)
  const allMetaEvents = await relayQuery(config, [
    { kinds: [39000], limit: 200 },
  ]);

  // Merge: use all metadata events, mark membership
  const memberSet = new Set(channelIds);
  const metaEvents = allMetaEvents;

  // NIP-DV: query the viewer's latest DM visibility snapshot (kind:30622).
  // The snapshot is `#p`-gated to its owner, so we query by `#p`=my pubkey.
  // Its `h` tags are the DM channel ids to hide from the sidebar.
  const visibilityEvents = await relayQuery(config, [
    { kinds: [KIND_DM_VISIBILITY], "#p": [identity.pubkey], limit: 1 },
  ]);
  const latestVisibility = visibilityEvents.reduce<RelayEvent | null>(
    (latest, ev) =>
      !latest || ev.created_at > latest.created_at ? ev : latest,
    null,
  );
  const hiddenDms = new Set(
    ((latestVisibility?.tags ?? []) as string[][])
      .filter((t) => t[0] === "h")
      .map((t) => t[1]),
  );

  // Convert kind:39000 events to the RawChannel shape the frontend expects.
  return metaEvents
    .map((ev) => {
      const tags = (ev.tags ?? []) as string[][];
      const getTag = (name: string) =>
        tags.find((t) => t[0] === name)?.[1] ?? null;
      const channelId = getTag("d") ?? "";
      const channelType = getTag("t") ?? "stream";
      const isPrivate = tags.some((t) => t[0] === "private");
      const isArchived = tags.some(
        (t) => t[0] === "archived" && t[1] === "true",
      );

      // Get participant pubkeys from the membership event for this channel
      const memberEvent = memberEvents.find((me) =>
        (me.tags ?? []).some(
          (t: string[]) => t[0] === "d" && t[1] === channelId,
        ),
      );
      const pTags = memberEvent
        ? ((memberEvent.tags ?? []) as string[][])
            .filter((t) => t[0] === "p")
            .map((t) => t[1])
        : [];

      return {
        id: channelId,
        name: getTag("name") ?? "",
        description: getTag("about") ?? "",
        channel_type: channelType as "stream" | "forum" | "dm",
        visibility: (isPrivate ? "private" : "open") as "open" | "private",
        topic: getTag("topic") ?? null,
        purpose: getTag("purpose") ?? null,
        member_count: pTags.length,
        last_message_at: null,
        archived_at: isArchived ? new Date().toISOString() : null,
        participants: pTags,
        participant_pubkeys: pTags,
        ttl_seconds: getTag("ttl") ? Number(getTag("ttl")) : null,
        ttl_deadline: getTag("ttl_deadline") ?? null,
        is_member: memberSet.has(channelId),
      };
    })
    .filter((c) => c.channel_type !== "dm" || !hiddenDms.has(c.id));
}

async function handleGetProfile(config: E2eConfig | undefined) {
  const identity = getIdentity(config);
  if (!identity) {
    const profileReadDelayMs = config?.mock?.profileReadDelayMs ?? 0;
    if (profileReadDelayMs > 0) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, profileReadDelayMs);
      });
    }

    const profileReadError = config?.mock?.profileReadError;
    if (profileReadError) {
      throw new Error(profileReadError);
    }

    return cloneProfile(ensureMockProfile(config));
  }

  // Pure Nostr: query kind:0 (profile metadata) for our pubkey.
  const events = await relayQuery(config, [
    { kinds: [0], authors: [identity.pubkey], limit: 1 },
  ]);
  if (events.length === 0) {
    return {
      pubkey: identity.pubkey,
      display_name: null,
      about: null,
      avatar_url: null,
      nip05_handle: null,
      owner_pubkey: null,
      has_profile_event: false,
    };
  }
  const content = JSON.parse(events[0].content ?? "{}");
  return {
    pubkey: identity.pubkey,
    display_name: content.display_name ?? content.name ?? null,
    about: content.about ?? null,
    avatar_url: content.picture ?? null,
    nip05_handle: content.nip05 ?? null,
    owner_pubkey: null,
    has_profile_event: true,
  };
}

async function handleUpdateProfile(
  args: {
    displayName?: string;
    avatarUrl?: string;
    about?: string;
    nip05Handle?: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const profileUpdateError = config?.mock?.profileUpdateError;
    const profileUpdateErrors = config?.mock?.profileUpdateErrors;
    const nextProfileUpdateError = profileUpdateErrors?.shift();
    if (nextProfileUpdateError) {
      throw new Error(nextProfileUpdateError);
    }

    if (profileUpdateError) {
      if (config?.mock) {
        config.mock.profileUpdateError = undefined;
      }
      throw new Error(profileUpdateError);
    }

    const profile = ensureMockProfile(config);
    const hasDisplayNameUpdate = typeof args.displayName === "string";
    const hasAvatarUrlUpdate = typeof args.avatarUrl === "string";
    const hasAboutUpdate = typeof args.about === "string";
    const hasNip05HandleUpdate = typeof args.nip05Handle === "string";
    const nextDisplayName = args.displayName?.trim() ?? "";
    const nextAvatarUrl = args.avatarUrl?.trim() ?? "";
    const nextAbout = args.about?.trim() ?? "";
    const nextNip05Handle = args.nip05Handle?.trim() ?? "";

    if (hasDisplayNameUpdate && nextDisplayName !== profile.display_name) {
      profile.display_name = nextDisplayName || null;
      applyMockDisplayName(profile.pubkey, profile.display_name);
    }
    if (hasAvatarUrlUpdate && nextAvatarUrl !== profile.avatar_url) {
      profile.avatar_url = nextAvatarUrl || null;
    }
    if (hasAboutUpdate && nextAbout !== profile.about) {
      profile.about = nextAbout || null;
    }
    if (hasNip05HandleUpdate && nextNip05Handle !== profile.nip05_handle) {
      profile.nip05_handle = nextNip05Handle || null;
    }

    return cloneProfile(profile);
  }

  // Read-merge-write: fetch current profile, merge, sign kind:0.
  const currentEvents = await relayQuery(config, [
    { kinds: [0], authors: [identity.pubkey], limit: 1 },
  ]);
  const currentContent = currentEvents[0]
    ? JSON.parse(currentEvents[0].content ?? "{}")
    : {};
  const profileContent = JSON.stringify({
    display_name: args.displayName ?? currentContent.display_name ?? undefined,
    name: currentContent.display_name ?? undefined,
    picture: args.avatarUrl ?? currentContent.picture ?? undefined,
    about: args.about ?? currentContent.about ?? undefined,
    nip05: args.nip05Handle ?? currentContent.nip05 ?? undefined,
  });
  await submitSignedEvent(config, {
    kind: 0,
    content: profileContent,
    tags: [],
  });

  // Return the updated profile in RawProfile shape
  const updated = JSON.parse(profileContent);
  return {
    pubkey: identity.pubkey,
    display_name: updated.display_name ?? null,
    about: updated.about ?? null,
    avatar_url: updated.picture ?? null,
    nip05_handle: updated.nip05 ?? null,
    owner_pubkey: null,
    has_profile_event: true,
  };
}

async function handleGetUserProfile(
  args: {
    pubkey?: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const pubkey = (args.pubkey ?? getMockMemberPubkey(config)).toLowerCase();
    const profile = getMockProfileByPubkey(pubkey);
    if (!profile) {
      throw new Error(`User ${pubkey} not found.`);
    }

    return cloneProfile(profile);
  }

  const targetPubkey = args.pubkey ?? identity.pubkey;
  const events = await relayQuery(config, [
    { kinds: [0], authors: [targetPubkey], limit: 1 },
  ]);
  if (events.length === 0) {
    return {
      pubkey: targetPubkey,
      display_name: null,
      about: null,
      avatar_url: null,
      nip05_handle: null,
      owner_pubkey: null,
      has_profile_event: false,
    };
  }
  const content = JSON.parse(events[0].content ?? "{}");
  return {
    pubkey: targetPubkey,
    display_name: content.display_name ?? content.name ?? null,
    about: content.about ?? null,
    avatar_url: content.picture ?? null,
    nip05_handle: content.nip05 ?? null,
    owner_pubkey: null,
    has_profile_event: true,
  };
}

async function handleGetUsersBatch(
  args: {
    pubkeys: string[];
  },
  config: E2eConfig | undefined,
) {
  const usersBatchDelayMs = config?.mock?.usersBatchDelayMs ?? 0;
  if (usersBatchDelayMs > 0) {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, usersBatchDelayMs);
    });
  }

  const identity = getIdentity(config);
  if (!identity) {
    const profiles: RawUsersBatchResponse["profiles"] = {};
    const missing: string[] = [];

    for (const pubkey of args.pubkeys) {
      const normalizedPubkey = pubkey.toLowerCase();
      const profile = getMockProfileByPubkey(normalizedPubkey);

      if (!profile) {
        missing.push(pubkey);
        continue;
      }

      profiles[normalizedPubkey] = {
        display_name: profile.display_name,
        name: profile.name ?? null,
        avatar_url: profile.avatar_url,
        nip05_handle: profile.nip05_handle,
        owner_pubkey: profile.owner_pubkey,
        is_agent: profile.is_agent ?? false,
      };
    }

    return {
      profiles,
      missing,
    };
  }

  const events = await relayQuery(config, [
    { kinds: [0], authors: args.pubkeys, limit: args.pubkeys.length },
  ]);
  const profiles: RawUsersBatchResponse["profiles"] = {};
  const found = new Set<string>();
  for (const ev of events) {
    const pk = ev.pubkey?.toLowerCase() ?? "";
    found.add(pk);
    const content = JSON.parse(ev.content ?? "{}");
    profiles[pk] = {
      display_name: content.display_name ?? content.name ?? null,
      name: content.name ?? null,
      avatar_url: content.picture ?? null,
      nip05_handle: content.nip05 ?? null,
      owner_pubkey:
        ((ev.tags ?? []) as string[][]).find(
          (tag) => Array.isArray(tag) && tag[0] === "auth" && tag.length === 4,
        )?.[1] ?? null,
      is_agent: Array.isArray(ev.tags)
        ? ev.tags.some(
            (tag) =>
              Array.isArray(tag) && tag[0] === "auth" && tag.length === 4,
          )
        : false,
    };
  }
  for (const pubkey of args.pubkeys) {
    const normalizedPubkey = pubkey.toLowerCase();
    if (found.has(normalizedPubkey)) {
      continue;
    }

    const profile = getMockProfileByPubkey(normalizedPubkey);
    if (!profile) {
      continue;
    }

    found.add(normalizedPubkey);
    profiles[normalizedPubkey] = {
      display_name: profile.display_name,
      name: profile.name ?? null,
      avatar_url: profile.avatar_url,
      nip05_handle: profile.nip05_handle,
      owner_pubkey: profile.owner_pubkey,
      is_agent: profile.is_agent ?? false,
    };
  }
  const missing = args.pubkeys.filter((p) => !found.has(p.toLowerCase()));
  return { profiles, missing };
}

async function handleSearchUsers(
  args: {
    query: string;
    limit?: number;
    cursor?: string | null;
  },
  config: E2eConfig | undefined,
) {
  const userSearchDelayMs = config?.mock?.userSearchDelayMs ?? 0;
  if (userSearchDelayMs > 0) {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, userSearchDelayMs);
    });
  }

  const identity = getIdentity(config);
  if (!identity) {
    const normalizedQuery = args.query.trim().toLowerCase();

    const limit = args.limit ?? 8;
    const page = Math.max(Number(args.cursor ?? 1) || 1, 1);
    const allResults = listMockProfiles()
      .filter((profile) => {
        if (normalizedQuery.length === 0) {
          return true;
        }

        const displayName = profile.display_name?.toLowerCase() ?? "";
        const nip05Handle = profile.nip05_handle?.toLowerCase() ?? "";
        const pubkey = profile.pubkey.toLowerCase();
        return (
          displayName.includes(normalizedQuery) ||
          nip05Handle.includes(normalizedQuery) ||
          pubkey.includes(normalizedQuery)
        );
      })
      .sort((left, right) => {
        const leftName = left.display_name ?? left.nip05_handle ?? left.pubkey;
        const rightName =
          right.display_name ?? right.nip05_handle ?? right.pubkey;
        return leftName.localeCompare(rightName);
      });
    const results = allResults
      .slice((page - 1) * limit, page * limit)
      .map((profile) => ({
        pubkey: profile.pubkey,
        display_name: profile.display_name,
        avatar_url: profile.avatar_url,
        nip05_handle: profile.nip05_handle,
        owner_pubkey: profile.owner_pubkey,
        is_agent: profile.is_agent ?? false,
      }));

    return {
      users: results,
      next_cursor: page * limit < allResults.length ? String(page + 1) : null,
    } satisfies RawSearchUsersResponse;
  }

  // NIP-50 search on kind:0 profiles
  const limit = args.limit ?? 8;
  const normalizedQuery = args.query.trim();
  const page = Math.max(Number(args.cursor ?? 1) || 1, 1);
  const filter =
    normalizedQuery.length === 0
      ? { kinds: [0], limit, page }
      : { kinds: [0], search: args.query, limit, page };
  const events = await relayQuery(config, [filter]);
  const users = events.map((ev) => {
    const content = JSON.parse(ev.content ?? "{}");
    return {
      pubkey: ev.pubkey ?? "",
      display_name: content.display_name ?? content.name ?? null,
      avatar_url: content.picture ?? null,
      nip05_handle: content.nip05 ?? null,
      owner_pubkey:
        ((ev.tags ?? []) as string[][]).find(
          (tag) => Array.isArray(tag) && tag[0] === "auth" && tag.length === 4,
        )?.[1] ?? null,
      is_agent: Array.isArray(ev.tags)
        ? ev.tags.some(
            (tag) =>
              Array.isArray(tag) && tag[0] === "auth" && tag.length === 4,
          )
        : false,
    };
  });
  return {
    users,
    next_cursor: users.length >= limit ? String(page + 1) : null,
  };
}

async function handleGetPresence(
  args: {
    pubkeys: string[];
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    return Object.fromEntries(
      args.pubkeys.map((pubkey) => [
        pubkey.toLowerCase(),
        getMockPresenceStatus(pubkey),
      ]),
    ) satisfies RawPresenceLookup;
  }

  if (args.pubkeys.length === 0) {
    return {} satisfies RawPresenceLookup;
  }

  // Presence is ephemeral (kind:20001) — mock returns from in-memory map.
  const events = await relayQuery(config, [
    { kinds: [20001], authors: args.pubkeys, limit: args.pubkeys.length },
  ]);
  const result: RawPresenceLookup = {};
  for (const ev of events) {
    // Synthesized presence events have ["p", subject_pubkey] tag
    const pTag = ((ev.tags ?? []) as string[][]).find((t) => t[0] === "p");
    const pk = pTag?.[1] ?? ev.pubkey ?? "";
    result[pk.toLowerCase()] = (ev.content ?? "offline") as PresenceStatus;
  }
  // Fill missing pubkeys with "offline"
  for (const pk of args.pubkeys) {
    if (!result[pk.toLowerCase()]) {
      result[pk.toLowerCase()] = "offline";
    }
  }
  return result;
}

async function handleEnsureStarterChannels(
  config: E2eConfig | undefined,
): Promise<RawChannelWithMembership[]> {
  const starterChannelError =
    config?.mock?.ensureStarterChannelsErrors?.shift();
  if (starterChannelError) {
    throw new Error(starterChannelError);
  }

  const currentPubkey = getMockMemberPubkey(config);
  const ensureMember = (channel: MockChannel) => {
    if (
      channel.members.some(
        (member) =>
          normalizePubkey(member.pubkey) === normalizePubkey(currentPubkey),
      )
    ) {
      return;
    }

    channel.members.push(createCurrentMember(config, "member"));
    syncMockChannel(channel);
    touchMockChannel(channel);
  };

  for (const channelName of [
    STARTER_GENERAL_CHANNEL_NAME,
    STARTER_WELCOME_CHANNEL_NAME,
  ]) {
    const channel = mockChannels.find(
      (candidate) =>
        candidate.name === channelName &&
        candidate.channel_type === "stream" &&
        candidate.visibility === "open" &&
        candidate.archived_at === null,
    );
    if (!channel) {
      throw new Error(`Starter channel ${channelName} not found.`);
    }
    ensureMember(channel);
  }

  return listMockChannels(config);
}

async function handleCreateChannel(
  args: {
    name: string;
    channelType: "stream" | "forum";
    visibility: "open" | "private";
    description?: string;
    ttlSeconds?: number;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  const ttlDeadline =
    typeof args.ttlSeconds === "number"
      ? new Date(Date.now() + args.ttlSeconds * 1_000).toISOString()
      : null;
  if (!identity) {
    const createChannelError = config?.mock?.createChannelErrors?.shift();
    if (createChannelError) {
      throw new Error(createChannelError);
    }

    const owner = createCurrentMember(config, "owner");
    const channel = createMockChannel({
      id: crypto.randomUUID(),
      name: args.name,
      channel_type: args.channelType,
      visibility: args.visibility,
      description: args.description ?? "",
      topic: null,
      purpose: null,
      last_message_at: null,
      archived_at: null,
      created_by: owner.pubkey,
      topic_set_by: null,
      topic_set_at: null,
      purpose_set_by: null,
      purpose_set_at: null,
      ttl_seconds: args.ttlSeconds ?? null,
      ttl_deadline: ttlDeadline,
      topic_required: false,
      max_members: null,
      nip29_group_id: null,
      created_minutes_ago: 0,
      updated_minutes_ago: 0,
      members: [owner],
    });
    mockChannels.push(channel);
    return toRawChannel(channel, config);
  }

  const channelId = crypto.randomUUID();
  const tags: string[][] = [
    ["h", channelId],
    ["name", args.name],
    ["channel_type", args.channelType],
    ["visibility", args.visibility],
  ];
  if (args.description) {
    tags.push(["about", args.description]);
  }
  if (typeof args.ttlSeconds === "number") {
    tags.push(["ttl", String(args.ttlSeconds)]);
  }
  await submitSignedEvent(config, { kind: 9007, content: "", tags });

  // Fetch the created channel via pure Nostr query.
  // The relay emits kind:39000 as a side effect of kind:9007.
  const metaEvents = await relayQuery(config, [
    { kinds: [39000], "#d": [channelId], limit: 1 },
  ]);
  const ev = metaEvents[0];
  if (!ev) {
    throw new Error(`Channel "${args.name}" not found after creation`);
  }
  const evTags = (ev.tags ?? []) as string[][];
  const getTag = (name: string) =>
    evTags.find((t) => t[0] === name)?.[1] ?? null;
  return {
    id: channelId,
    name: getTag("name") ?? args.name,
    description: getTag("about") ?? args.description ?? null,
    channel_type: args.channelType,
    visibility: args.visibility,
    topic: null,
    purpose: null,
    role: "owner",
    archived_at: null,
    ttl_seconds: args.ttlSeconds ?? null,
    ttl_deadline: ttlDeadline,
    created_at: ev.created_at
      ? new Date(ev.created_at * 1000).toISOString()
      : new Date().toISOString(),
  };
}

async function handleOpenDm(
  args: {
    pubkeys: string[];
  },
  config: E2eConfig | undefined,
) {
  const delayMs = config?.mock?.openDmDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }
  const openDmError = config?.mock?.openDmErrors?.shift();
  if (openDmError) {
    throw new Error(openDmError);
  }

  const normalizedPubkeys = normalizeParticipantPubkeys(args.pubkeys);
  if (normalizedPubkeys.length === 0) {
    throw new Error("Select at least one person to start a DM.");
  }

  const currentPubkey = getMockMemberPubkey(config).toLowerCase();
  const participantPubkeys = normalizeParticipantPubkeys([
    currentPubkey,
    ...normalizedPubkeys.filter((pubkey) => pubkey !== currentPubkey),
  ]);
  const existingChannel = findMockDmByParticipantPubkeys(participantPubkeys);
  if (existingChannel) {
    markMockManagedAgentChannelReady(normalizedPubkeys, existingChannel.id);
    return toRawChannel(existingChannel, config);
  }

  const identity = getIdentity(config);
  if (!identity) {
    const members = participantPubkeys.map((pubkey) =>
      createMockMember(pubkey, "member", 0),
    );
    const channel = createMockChannel({
      id: crypto.randomUUID(),
      name:
        participantPubkeys.length === 2
          ? "DM"
          : `Group DM (${participantPubkeys.length})`,
      channel_type: "dm",
      visibility: "private",
      description: "Direct message conversation",
      topic: null,
      purpose: null,
      last_message_at: null,
      archived_at: null,
      created_by: getMockMemberPubkey(config),
      topic_set_by: null,
      topic_set_at: null,
      purpose_set_by: null,
      purpose_set_at: null,
      topic_required: false,
      max_members: participantPubkeys.length,
      nip29_group_id: null,
      created_minutes_ago: 0,
      updated_minutes_ago: 0,
      members,
    });
    syncMockChannel(channel);
    mockChannels.push(channel);
    markMockManagedAgentChannelReady(normalizedPubkeys, channel.id);
    return toRawChannel(channel, config);
  }

  // Submit kind:41010 (DM open) with p-tags for participants
  const tags = normalizedPubkeys.map((pk) => ["p", pk]);
  const result = await submitSignedEvent(config, {
    kind: 41010,
    content: "",
    tags,
  });
  // Parse channel_id from response message
  const respJson = JSON.parse(result.message.replace("response:", "") || "{}");
  const channelId = respJson.channel_id ?? "";

  // Fetch channel metadata
  const metaEvents = await relayQuery(config, [
    { kinds: [39000], "#d": [channelId], limit: 1 },
  ]);
  const ev = metaEvents[0];
  const evTags = (ev?.tags ?? []) as string[][];
  const getTag = (name: string) =>
    evTags.find((t) => t[0] === name)?.[1] ?? null;
  return {
    id: channelId,
    name: getTag("name") ?? "DM",
    description: null,
    channel_type: "dm",
    visibility: "private",
    topic: null,
    purpose: null,
    role: "member",
    archived_at: null,
    ttl_seconds: null,
    ttl_deadline: null,
    created_at: ev?.created_at
      ? new Date(ev.created_at * 1000).toISOString()
      : new Date().toISOString(),
  };
}

function markMockManagedAgentChannelReady(
  participantPubkeys: string[],
  channelId: string,
) {
  for (const agent of mockManagedAgents) {
    if (
      agent.status !== "running" ||
      !participantPubkeys.includes(agent.pubkey)
    )
      continue;
    const marker = `subscribed to channel ${channelId}`;
    if (!agent.log_lines.includes(marker)) agent.log_lines.push(marker);
  }
}

async function handleHideDm(
  args: { channelId: string },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const index = mockChannels.findIndex(
      (channel) => channel.id === args.channelId,
    );
    if (index === -1) {
      throw new Error(`DM ${args.channelId} not found.`);
    }
    // Remove from mock list (simulates hiding from sidebar).
    mockChannels.splice(index, 1);
    return;
  }

  // Submit kind:41012 (DM hide) with h-tag
  await submitSignedEvent(config, {
    kind: 41012,
    content: "",
    tags: [["h", args.channelId]],
  });
}

async function handleGetChannelDetails(
  args: { channelId: string },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    return toRawChannelDetail(getMockChannel(args.channelId), config);
  }

  const metaEvents = await relayQuery(config, [
    { kinds: [39000], "#d": [args.channelId], limit: 1 },
  ]);
  const ev = metaEvents[0];
  const evTags = (ev?.tags ?? []) as string[][];
  const getTag = (name: string) =>
    evTags.find((t) => t[0] === name)?.[1] ?? null;

  // Get members for member_count
  const memberEvents = await relayQuery(config, [
    { kinds: [39002], "#d": [args.channelId], limit: 1 },
  ]);
  const memberTags = ((memberEvents[0]?.tags ?? []) as string[][]).filter(
    (t) => t[0] === "p",
  );

  return {
    id: args.channelId,
    name: getTag("name") ?? "",
    description: getTag("about") ?? null,
    channel_type: getTag("t") ?? "stream",
    visibility: evTags.some((t) => t[0] === "private") ? "private" : "open",
    topic: getTag("topic") ?? null,
    purpose: getTag("purpose") ?? null,
    member_count: memberTags.length,
    role: "member",
    archived_at: evTags.some((t) => t[0] === "archived" && t[1] === "true")
      ? new Date().toISOString()
      : null,
    ttl_seconds: getTag("ttl") ? Number(getTag("ttl")) : null,
    ttl_deadline: getTag("ttl_deadline") ?? null,
    created_at: ev?.created_at
      ? new Date(ev.created_at * 1000).toISOString()
      : new Date().toISOString(),
  };
}

async function handleGetChannelMembers(
  args: { channelId: string },
  config: E2eConfig | undefined,
): Promise<RawChannelMembersResponse> {
  const delayMs = config?.mock?.channelMembersReadDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    return {
      members: cloneMembers(channel.members),
      next_cursor: null,
    };
  }

  const memberEvents = await relayQuery(config, [
    { kinds: [39002], "#d": [args.channelId], limit: 1 },
  ]);
  const memberTags = ((memberEvents[0]?.tags ?? []) as string[][]).filter(
    (t) => t[0] === "p",
  );
  const members = memberTags.map((t) => ({
    pubkey: t[1],
    role: (t[3] ?? t[2] ?? "member") as
      | "owner"
      | "admin"
      | "member"
      | "guest"
      | "bot",
    is_agent: (t[3] ?? t[2]) === "bot",
    display_name: null,
    avatar_url: null,
    joined_at: new Date().toISOString(),
  }));
  return { members, next_cursor: null };
}

async function handleUpdateChannel(
  args: {
    channelId: string;
    name?: string;
    description?: string;
    visibility?: "open" | "private";
    ttlSeconds?: number | null;
  },
  config: E2eConfig | undefined,
) {
  const delayMs = config?.mock?.updateChannelDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    if (args.name !== undefined) {
      channel.name = args.name;
    }
    if (args.description !== undefined) {
      channel.description = args.description;
    }
    if (args.visibility !== undefined) {
      channel.visibility = args.visibility;
    }
    if (args.ttlSeconds !== undefined) {
      channel.ttl_seconds = args.ttlSeconds;
      channel.ttl_deadline =
        args.ttlSeconds === null
          ? null
          : new Date(Date.now() + args.ttlSeconds * 1000).toISOString();
    }
    touchMockChannel(channel);
    return toRawChannelDetail(channel, config);
  }

  const tags: string[][] = [["h", args.channelId]];
  if (args.name !== undefined) {
    tags.push(["name", args.name]);
  }
  if (args.description !== undefined) {
    tags.push(["about", args.description]);
  }
  if (args.visibility !== undefined) {
    tags.push(["visibility", args.visibility]);
  }
  if (args.ttlSeconds !== undefined) {
    tags.push(["ttl", args.ttlSeconds === null ? "" : String(args.ttlSeconds)]);
  }
  await submitSignedEvent(config, { kind: 9002, content: "", tags });

  // Re-fetch updated metadata
  const metaEvents = await relayQuery(config, [
    { kinds: [39000], "#d": [args.channelId], limit: 1 },
  ]);
  const ev = metaEvents[0];
  const evTags = (ev?.tags ?? []) as string[][];
  const getTag = (name: string) =>
    evTags.find((t) => t[0] === name)?.[1] ?? null;
  const ttlTag = getTag("ttl");
  const ttlSeconds = ttlTag === null || ttlTag === "" ? null : Number(ttlTag);
  return {
    id: args.channelId,
    name: getTag("name") ?? "",
    description: getTag("about") ?? null,
    channel_type: getTag("t") ?? "stream",
    visibility: getTag("visibility") ?? "open",
    topic: getTag("topic") ?? null,
    purpose: getTag("purpose") ?? null,
    member_count: 0,
    role: "owner",
    archived_at: null,
    ttl_seconds: ttlSeconds,
    ttl_deadline:
      ttlSeconds === null
        ? null
        : new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    created_at: ev?.created_at
      ? new Date(ev.created_at * 1000).toISOString()
      : new Date().toISOString(),
  };
}

async function handleSetChannelTopic(
  args: {
    channelId: string;
    topic: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    const nextTopic = args.topic.trim();

    channel.topic = nextTopic.length > 0 ? nextTopic : null;
    channel.topic_set_by = getMockMemberPubkey(config);
    channel.topic_set_at = new Date().toISOString();
    touchMockChannel(channel);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9002,
    content: "",
    tags: [
      ["h", args.channelId],
      ["topic", args.topic],
    ],
  });
}

async function handleSetChannelPurpose(
  args: {
    channelId: string;
    purpose: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    const nextPurpose = args.purpose.trim();

    channel.purpose = nextPurpose.length > 0 ? nextPurpose : null;
    channel.purpose_set_by = getMockMemberPubkey(config);
    channel.purpose_set_at = new Date().toISOString();
    touchMockChannel(channel);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9002,
    content: "",
    tags: [
      ["h", args.channelId],
      ["purpose", args.purpose],
    ],
  });
}

type MockUpdaterChannel = {
  onmessage?: (event: { event: "Finished" }) => void;
};

function notifyUpdaterFinished(payload: unknown) {
  const channel = (payload as { onEvent?: MockUpdaterChannel } | null)?.onEvent;
  channel?.onmessage?.({ event: "Finished" });
}

function handleUpdaterCheck(config: E2eConfig | undefined) {
  if (!config?.mock?.updateAvailable) {
    return null;
  }

  const version = config.mock.updateVersion ?? "0.3.18";

  return {
    rid: 42,
    currentVersion: "0.3.17",
    version,
    date: "2026-06-12T00:00:00Z",
    body: `Mock update ${version}`,
    rawJson: null,
  };
}

async function handleUpdaterDownload(
  payload: unknown,
  config: E2eConfig | undefined,
) {
  const delayMs = config?.mock?.updateDownloadDelayMs ?? 0;

  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  notifyUpdaterFinished(payload);
  return 43;
}

function handleUpdaterInstall() {
  return null;
}

async function handleRestart(config: E2eConfig | undefined) {
  const delayMs = config?.mock?.restartDelayMs ?? 0;

  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  return null;
}

async function handleArchiveChannel(
  args: { channelId: string },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    channel.archived_at = new Date().toISOString();
    touchMockChannel(channel);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9002,
    content: "",
    tags: [
      ["h", args.channelId],
      ["archived", "true"],
    ],
  });
}

async function handleUnarchiveChannel(
  args: { channelId: string },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    channel.archived_at = null;
    touchMockChannel(channel);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9002,
    content: "",
    tags: [
      ["h", args.channelId],
      ["archived", "false"],
    ],
  });
}

async function handleDeleteChannel(
  args: { channelId: string },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const index = mockChannels.findIndex(
      (channel) => channel.id === args.channelId,
    );
    if (index === -1) {
      throw new Error(`Channel ${args.channelId} not found.`);
    }

    mockChannels.splice(index, 1);
    mockMessages.delete(args.channelId);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9008,
    content: "",
    tags: [["h", args.channelId]],
  });
}

async function handleAddChannelMembers(
  args: {
    channelId: string;
    pubkeys: string[];
    role?: RawChannelMember["role"];
  },
  config: E2eConfig | undefined,
): Promise<RawAddChannelMembersResponse> {
  const addChannelMembersDelayMs = config?.mock?.addChannelMembersDelayMs ?? 0;
  if (addChannelMembersDelayMs > 0) {
    await new Promise((resolve) =>
      window.setTimeout(resolve, addChannelMembersDelayMs),
    );
  }
  const configuredErrors = config?.mock?.addChannelMembersErrors;
  if (configuredErrors && configuredErrors.length > 0) {
    const index = Math.min(
      addChannelMembersCallCount,
      configuredErrors.length - 1,
    );
    addChannelMembersCallCount += 1;
    const error = configuredErrors[index];
    if (error) {
      return {
        added: [],
        errors: args.pubkeys.map((pubkey) => ({ pubkey, error })),
      };
    }
  }
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    const added: string[] = [];
    const errors: RawAddChannelMembersResponse["errors"] = [];
    const existingPubkeys = new Set(
      channel.members.map((member) => normalizePubkey(member.pubkey)),
    );

    for (const pubkey of args.pubkeys) {
      const normalizedPubkey = normalizePubkey(pubkey);
      if (existingPubkeys.has(normalizedPubkey)) {
        errors.push({
          pubkey,
          error: "Already a member.",
        });
        continue;
      }

      existingPubkeys.add(normalizedPubkey);
      added.push(pubkey);
    }

    // DM participant sets are immutable. Adding a member creates or reuses a
    // separate DM for the expanded set instead of mutating the source channel.
    const targetChannel =
      channel.channel_type === "dm" && added.length > 0
        ? getMockChannel(
            (
              await handleOpenDm(
                {
                  pubkeys: [
                    ...channel.members.map((member) => member.pubkey),
                    ...added,
                  ],
                },
                config,
              )
            ).id,
          )
        : channel;

    for (const pubkey of added) {
      const existingMember = targetChannel.members.find(
        (member) => normalizePubkey(member.pubkey) === normalizePubkey(pubkey),
      );
      if (existingMember) {
        existingMember.role = args.role ?? "member";
        existingMember.is_agent =
          args.role === "bot" ||
          mockAgentPubkeys.has(pubkey) ||
          mockManagedAgents.some((agent) => agent.pubkey === pubkey);
        existingMember.display_name = mockDisplayNames.get(pubkey) ?? null;
        continue;
      }
      targetChannel.members.push({
        pubkey,
        role: args.role ?? "member",
        is_agent:
          args.role === "bot" ||
          mockAgentPubkeys.has(pubkey) ||
          mockManagedAgents.some((agent) => agent.pubkey === pubkey),
        joined_at: new Date().toISOString(),
        display_name: mockDisplayNames.get(pubkey) ?? null,
      });
    }

    syncMockChannel(targetChannel);
    touchMockChannel(targetChannel);
    syncMockRelayAgentsFromManagedAgents();
    return {
      added,
      errors,
    };
  }

  const added: string[] = [];
  const errors: RawAddChannelMembersResponse["errors"] = [];
  for (const pubkey of args.pubkeys) {
    try {
      const tags: string[][] = [
        ["h", args.channelId],
        ["p", pubkey],
      ];
      if (args.role) {
        tags.push(["role", args.role]);
      }
      await submitSignedEvent(config, { kind: 9000, content: "", tags });
      added.push(pubkey);
    } catch (e) {
      errors.push({ pubkey, error: String(e) });
    }
  }
  return { added, errors };
}

async function handleRemoveChannelMember(
  args: {
    channelId: string;
    pubkey: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    channel.members = channel.members.filter(
      (member) => member.pubkey !== args.pubkey,
    );
    syncMockChannel(channel);
    touchMockChannel(channel);
    syncMockRelayAgentsFromManagedAgents();
    return;
  }

  await submitSignedEvent(config, {
    kind: 9001,
    content: "",
    tags: [
      ["h", args.channelId],
      ["p", args.pubkey],
    ],
  });
}

async function handleJoinChannel(
  args: {
    channelId: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const joinChannelError = config?.mock?.joinChannelErrors?.shift();
    if (joinChannelError) {
      throw new Error(joinChannelError);
    }

    const channel = getMockChannel(args.channelId);
    const currentPubkey = getMockMemberPubkey(config);

    if (channel.members.some((member) => member.pubkey === currentPubkey)) {
      return;
    }

    channel.members.push(createCurrentMember(config, "member"));
    syncMockChannel(channel);
    touchMockChannel(channel);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9021,
    content: "",
    tags: [["h", args.channelId]],
  });
}

async function handleLeaveChannel(
  args: {
    channelId: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    const channel = getMockChannel(args.channelId);
    const currentPubkey = getMockMemberPubkey(config);

    channel.members = channel.members.filter(
      (member) => member.pubkey !== currentPubkey,
    );
    syncMockChannel(channel);
    touchMockChannel(channel);
    return;
  }

  await submitSignedEvent(config, {
    kind: 9022,
    content: "",
    tags: [["h", args.channelId]],
  });
}

async function handleGetFeed(
  args: {
    since?: number;
    limit?: number;
    types?: string;
  },
  config: E2eConfig | undefined,
): Promise<RawHomeFeedResponse> {
  const feedReadError = config?.mock?.feedReadError;
  if (feedReadError) {
    throw new Error(feedReadError);
  }

  const identity = getIdentity(config);
  if (!identity) {
    const now = Math.floor(Date.now() / 1000);
    const limit = args.limit ?? 50;
    const wantedTypes =
      args.types
        ?.split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0) ?? [];
    const includeType = (type: string) =>
      wantedTypes.length === 0 || wantedTypes.includes(type);

    const currentPubkey = getMockMemberPubkey(config).toLowerCase();
    const defaultFeed: RawHomeFeedResponse["feed"] =
      currentPubkey === ALICE_PUBKEY
        ? {
            mentions: [
              {
                id: "mock-feed-alice-mention",
                kind: 9,
                pubkey: BOB_PUBKEY,
                content: "Alice, can you sanity-check the new design mocks?",
                created_at: now - 90,
                channel_id: "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e",
                channel_name: "design",
                tags: [
                  ["e", "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e"],
                  ["p", ALICE_PUBKEY],
                ],
                category: "mention" as const,
              },
            ],
            needs_action: [
              {
                id: "mock-feed-alice-reminder",
                kind: 40007,
                pubkey:
                  "0000000000000000000000000000000000000000000000000000000000000000",
                content: "Reminder: post the engineering launch note.",
                created_at: now - 15 * 60,
                channel_id: "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9",
                channel_name: "engineering",
                tags: [
                  ["e", "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9"],
                  ["p", ALICE_PUBKEY],
                ],
                category: "needs_action" as const,
              },
            ],
            activity: [
              {
                id: "mock-feed-alice-self-activity",
                kind: 9,
                pubkey: ALICE_PUBKEY,
                content: "I posted the latest design review summary.",
                created_at: now - 25 * 60,
                channel_id: "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e",
                channel_name: "design",
                tags: [["e", "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e"]],
                category: "activity" as const,
              },
              {
                id: "mock-feed-alice-activity",
                kind: 9,
                pubkey: BOB_PUBKEY,
                content: "Engineering signed off on the desktop build.",
                created_at: now - 42 * 60,
                channel_id: "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9",
                channel_name: "engineering",
                tags: [["e", "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9"]],
                category: "activity" as const,
              },
            ],
            agent_activity: [
              {
                id: "mock-feed-alice-agent",
                kind: 43003,
                pubkey:
                  "db0b028cd36f4d3e36c8300cce87252c1f7fc9495ffecc53f393fcac341ffd36",
                content: "Agent progress: design review summary complete.",
                created_at: now - 2 * 60 * 60,
                channel_id: "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9",
                channel_name: "engineering",
                tags: [["e", "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9"]],
                category: "agent_activity" as const,
              },
            ],
          }
        : currentPubkey === DEFAULT_REAL_IDENTITY.pubkey.toLowerCase()
          ? {
              mentions: [
                {
                  id: "mock-feed-tyler-mention",
                  kind: 9,
                  pubkey: ALICE_PUBKEY,
                  content: "Tyler, can you review the DM onboarding copy?",
                  created_at: now - 90,
                  channel_id: "f48efb06-0c93-5025-aac9-2e646bb6bfa8",
                  channel_name: "alice-tyler",
                  tags: [
                    ["e", "f48efb06-0c93-5025-aac9-2e646bb6bfa8"],
                    ["p", DEFAULT_REAL_IDENTITY.pubkey],
                  ],
                  category: "mention" as const,
                },
              ],
              needs_action: [
                {
                  id: "mock-feed-tyler-reminder",
                  kind: 40007,
                  pubkey:
                    "0000000000000000000000000000000000000000000000000000000000000000",
                  content: "Reminder: answer Bob in the launch DM thread.",
                  created_at: now - 15 * 60,
                  channel_id: "7eb9f239-9393-50b0-bd76-d85eef0511c7",
                  channel_name: "bob-tyler",
                  tags: [
                    ["e", "7eb9f239-9393-50b0-bd76-d85eef0511c7"],
                    ["p", DEFAULT_REAL_IDENTITY.pubkey],
                  ],
                  category: "needs_action" as const,
                },
              ],
              activity: [
                {
                  id: "mock-feed-tyler-self-activity",
                  kind: 9,
                  pubkey: DEFAULT_REAL_IDENTITY.pubkey,
                  content: "I sent the follow-up in the Alice DM.",
                  created_at: now - 25 * 60,
                  channel_id: "f48efb06-0c93-5025-aac9-2e646bb6bfa8",
                  channel_name: "alice-tyler",
                  tags: [["e", "f48efb06-0c93-5025-aac9-2e646bb6bfa8"]],
                  category: "activity" as const,
                },
              ],
              agent_activity: [
                {
                  id: "mock-feed-tyler-agent",
                  kind: 43003,
                  pubkey:
                    "db0b028cd36f4d3e36c8300cce87252c1f7fc9495ffecc53f393fcac341ffd36",
                  content: "Agent progress: DM summary complete.",
                  created_at: now - 2 * 60 * 60,
                  channel_id: "f48efb06-0c93-5025-aac9-2e646bb6bfa8",
                  channel_name: "alice-tyler",
                  tags: [["e", "f48efb06-0c93-5025-aac9-2e646bb6bfa8"]],
                  category: "agent_activity" as const,
                },
              ],
            }
          : {
              mentions: [
                {
                  id: "mock-feed-mention",
                  kind: 9,
                  pubkey: ALICE_PUBKEY,
                  content: "Please review the release checklist.",
                  created_at: now - 90,
                  channel_id: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
                  channel_name: "general",
                  tags: [
                    ["e", "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50"],
                    ["p", currentPubkey],
                  ],
                  category: "mention" as const,
                },
              ],
              needs_action: [
                {
                  id: "mock-feed-reminder",
                  kind: 40007,
                  pubkey:
                    "0000000000000000000000000000000000000000000000000000000000000000",
                  content: "Reminder: update the launch plan before lunch.",
                  created_at: now - 15 * 60,
                  channel_id: "94a444a4-c0a3-5966-ab05-530c6ddc2301",
                  channel_name: "agents",
                  tags: [
                    ["e", "94a444a4-c0a3-5966-ab05-530c6ddc2301"],
                    ["p", currentPubkey],
                  ],
                  category: "needs_action" as const,
                },
              ],
              activity: [
                {
                  id: "mock-feed-self-activity",
                  kind: 9,
                  pubkey: currentPubkey,
                  content: "I posted a note about the launch checklist.",
                  created_at: now - 25 * 60,
                  channel_id: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
                  channel_name: "general",
                  tags: [["e", "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50"]],
                  category: "activity" as const,
                },
                {
                  id: "mock-feed-activity",
                  kind: 9,
                  pubkey: BOB_PUBKEY,
                  content: "Engineering shipped the desktop build.",
                  created_at: now - 42 * 60,
                  channel_id: "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9",
                  channel_name: "engineering",
                  tags: [["e", "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9"]],
                  category: "activity" as const,
                },
              ],
              agent_activity: [
                {
                  id: "mock-feed-agent",
                  kind: 43003,
                  pubkey:
                    "db0b028cd36f4d3e36c8300cce87252c1f7fc9495ffecc53f393fcac341ffd36",
                  content: "Agent progress: channel index complete.",
                  created_at: now - 2 * 60 * 60,
                  channel_id: "94a444a4-c0a3-5966-ab05-530c6ddc2301",
                  channel_name: "agents",
                  tags: [["e", "94a444a4-c0a3-5966-ab05-530c6ddc2301"]],
                  category: "agent_activity" as const,
                },
              ],
            };

    const mergeFeedCategory = (
      category: keyof RawHomeFeedResponse["feed"],
    ): RawFeedItem[] =>
      includeType(category)
        ? [...mockFeedOverrides[category], ...defaultFeed[category]]
            .sort((left, right) => right.created_at - left.created_at)
            .slice(0, limit)
        : [];

    const mentions = mergeFeedCategory("mentions");
    const needsAction = mergeFeedCategory("needs_action");
    const activity = mergeFeedCategory("activity");
    const agentActivity = mergeFeedCategory("agent_activity");

    return {
      feed: {
        mentions,
        needs_action: needsAction,
        activity,
        agent_activity: agentActivity,
      },
      meta: {
        since: args.since ?? now - 7 * 24 * 60 * 60,
        total:
          mentions.length +
          needsAction.length +
          activity.length +
          agentActivity.length,
        generated_at: now,
      },
    };
  }

  // Feed is composed of multiple queries: mentions (#p), activity, approvals.
  // For e2e, return a minimal feed structure with mentions.
  const limit = args.limit ?? 50;
  const mentionEvents = await relayQuery(config, [
    { kinds: [9, 40002, 45001, 45003], "#p": [identity.pubkey], limit },
  ]);

  // Look up channel names for feed items
  const channelIdsInFeed = [
    ...new Set(
      mentionEvents
        .map(
          (ev) =>
            ((ev.tags ?? []) as string[][]).find((t) => t[0] === "h")?.[1],
        )
        .filter(Boolean) as string[],
    ),
  ];
  const channelNameMap = new Map<string, string>();
  if (channelIdsInFeed.length > 0) {
    const metaEvents = await relayQuery(config, [
      {
        kinds: [39000],
        "#d": channelIdsInFeed,
        limit: channelIdsInFeed.length,
      },
    ]);
    for (const me of metaEvents) {
      const d = ((me.tags ?? []) as string[][]).find((t) => t[0] === "d")?.[1];
      const name = ((me.tags ?? []) as string[][]).find(
        (t) => t[0] === "name",
      )?.[1];
      if (d && name) channelNameMap.set(d, name);
    }
  }

  const items = mentionEvents.map((ev) => {
    const chId =
      ((ev.tags ?? []) as string[][]).find((t) => t[0] === "h")?.[1] ?? null;
    return {
      id: ev.id ?? "",
      pubkey: ev.pubkey ?? "",
      content: ev.content ?? "",
      created_at: ev.created_at ?? 0,
      kind: ev.kind ?? 9,
      tags: (ev.tags ?? []) as string[][],
      channel_id: chId,
      channel_name: chId ? (channelNameMap.get(chId) ?? "") : "",
      // Native-shaped: get_feed emits channel_type: null (Option<String>),
      // never omits the key. Keeping the bridge faithful here is what lets
      // the DM dedupe e2e catch null-vs-undefined regressions at the API
      // conversion seam.
      channel_type: null,
      category: "mention" as const,
    };
  });
  return {
    feed: {
      mentions: items,
      needs_action: [],
      activity: [],
      agent_activity: [],
    },
    meta: {
      since: Math.floor(Date.now() / 1000) - 7 * 86400,
      total: items.length,
      generated_at: Math.floor(Date.now() / 1000),
    },
  };
}

async function delayAgentList(config: E2eConfig | undefined) {
  const agentListDelayMs = config?.mock?.agentListDelayMs ?? 0;
  if (agentListDelayMs > 0) {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, agentListDelayMs);
    });
  }
}

async function handleListRelayAgents(
  config: E2eConfig | undefined,
): Promise<RawRelayAgent[]> {
  await delayAgentList(config);
  syncMockRelayAgentsFromManagedAgents();
  return mockRelayAgents.map(cloneRelayAgent);
}

function withMockRuntimeConfigMetadata(
  runtime: RawAcpRuntimeCatalogEntry,
): RawAcpRuntimeCatalogEntry {
  return {
    ...runtime,
    node_required: runtime.node_required ?? false,
    auth_status: runtime.auth_status ?? { status: "unknown" },
    model_env_var:
      "model_env_var" in runtime
        ? runtime.model_env_var
        : runtime.id === "buzz-agent"
          ? "BUZZ_AGENT_MODEL"
          : runtime.id === "goose"
            ? "GOOSE_MODEL"
            : null,
    provider_env_var:
      "provider_env_var" in runtime
        ? runtime.provider_env_var
        : runtime.id === "buzz-agent"
          ? "BUZZ_AGENT_PROVIDER"
          : runtime.id === "goose"
            ? "GOOSE_PROVIDER"
            : null,
    thinking_env_var:
      "thinking_env_var" in runtime
        ? runtime.thinking_env_var
        : runtime.id === "buzz-agent"
          ? "BUZZ_AGENT_THINKING_EFFORT"
          : runtime.id === "goose"
            ? "GOOSE_THINKING_EFFORT"
            : null,
  };
}

let runtimeCatalogDiscoveryCount = 0;
let operatorSettingsDiscoveryCount = 0;
let mockInstallCompleted = false;

async function handleDiscoverAcpRuntimes(
  config: E2eConfig | undefined,
): Promise<RawAcpRuntimeCatalogEntry[]> {
  const delayMs = config?.mock?.acpRuntimesDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, delayMs);
    });
  }

  const afterInstallSequence =
    config?.mock?.acpRuntimesCatalogAfterInstallSequence;
  if (mockInstallCompleted && afterInstallSequence?.length) {
    const index = Math.min(
      runtimeCatalogDiscoveryCount,
      afterInstallSequence.length - 1,
    );
    runtimeCatalogDiscoveryCount += 1;
    return afterInstallSequence[index].map(withMockRuntimeConfigMetadata);
  }
  const afterInstall = config?.mock?.acpRuntimesCatalogAfterInstall;
  if (mockInstallCompleted && afterInstall) {
    return afterInstall.map(withMockRuntimeConfigMetadata);
  }
  const sequence = config?.mock?.acpRuntimesCatalogSequence;
  if (sequence && sequence.length > 0) {
    const index = Math.min(runtimeCatalogDiscoveryCount, sequence.length - 1);
    runtimeCatalogDiscoveryCount += 1;
    return sequence[index].map(withMockRuntimeConfigMetadata);
  }
  const configured = config?.mock?.acpRuntimesCatalog;
  if (configured) {
    return configured.map(withMockRuntimeConfigMetadata);
  }
  const defaultCatalog: RawAcpRuntimeCatalogEntry[] = [
    {
      id: "goose",
      label: "Goose",
      avatar_url: "",
      availability: "available",
      command: "goose",
      binary_path: "/usr/local/bin/goose",
      default_args: ["acp"],
      mcp_command: null,
      install_hint: "Install Goose via the official install script.",
      install_instructions_url: "https://block.github.io/goose/",
      can_auto_install: true,
      underlying_cli_path: null,
      node_required: false,
      auth_status: { status: "not_applicable" },
      login_hint: undefined,
    },
    {
      id: "claude",
      label: "Claude Code",
      avatar_url: "",
      availability: "adapter_missing",
      command: null,
      binary_path: null,
      default_args: [],
      mcp_command: null,
      install_hint: "Install the Claude Code ACP adapter via npm.",
      install_instructions_url:
        "https://www.npmjs.com/package/@anthropic-ai/claude-agent-acp",
      can_auto_install: true,
      underlying_cli_path: "/usr/local/bin/claude",
      node_required: false,
      auth_status: { status: "unknown" },
      login_hint: undefined,
    },
    {
      id: "codex",
      label: "Codex",
      avatar_url: "",
      availability: "not_installed",
      command: null,
      binary_path: null,
      default_args: [],
      mcp_command: null,
      install_hint:
        "The codex-acp adapter must be built from source. See the GitHub repo.",
      install_instructions_url: "https://github.com/openai/codex",
      can_auto_install: false,
      underlying_cli_path: null,
      node_required: false,
      auth_status: { status: "unknown" },
      login_hint: undefined,
    },
    {
      id: "buzz-agent",
      label: "Buzz Agent",
      avatar_url: "",
      availability: "available",
      command: "buzz-agent",
      binary_path: "/usr/local/bin/buzz-agent",
      default_args: [],
      mcp_command: "buzz-dev-mcp",
      install_hint: "Built into Polyphonic.",
      install_instructions_url: "",
      can_auto_install: false,
      underlying_cli_path: null,
      node_required: false,
      auth_status: { status: "not_applicable" },
      login_hint: undefined,
    },
  ];
  return defaultCatalog.map(withMockRuntimeConfigMetadata);
}

async function handleDiscoverAcpAuthMethods(
  args: { runtimeId?: string },
  config: E2eConfig | undefined,
): Promise<RawAcpAuthMethodsResult> {
  const globalError = config?.mock?.acpAuthMethodsError;
  if (globalError) {
    throw new Error(globalError);
  }
  const runtimeId = args.runtimeId ?? "";
  const perRuntimeError = config?.mock?.acpAuthMethodsErrors?.[runtimeId];
  if (perRuntimeError) {
    throw new Error(perRuntimeError);
  }
  const configured = config?.mock?.acpAuthMethods?.[runtimeId];
  if (configured) {
    return configured;
  }
  return { methods: [] };
}

async function handleConnectAcpRuntime(
  _args: { request?: { runtimeId?: string; methodId?: string } },
  config: E2eConfig | undefined,
): Promise<RawConnectAcpRuntimeResult> {
  const error = config?.mock?.connectAcpRuntimeError;
  if (error) {
    throw new Error(error);
  }
  const delayMs = config?.mock?.connectAcpRuntimeDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }
  return config?.mock?.connectAcpRuntimeResult ?? { launched: true };
}

// Per-page install call counter. Reset each test run because this module is
// re-evaluated via addInitScript, so the counter starts at 0 for every test.
let installCallCount = 0;
let addChannelMembersCallCount = 0;
let mockGlobalAgentConfig: {
  env_vars: Record<string, string>;
  provider: string | null;
  model: string | null;
  preferred_runtime?: string | null;
} | null = null;

// Per-page get_nsec call counter for sequenced error testing.
let nsecCallCount = 0;

// Per-page confirm_team_snapshot_import call counter for sequenced error testing.
let teamSnapshotConfirmCallCount = 0;
const automaticHermesSelection: HermesRuntimeSelectionV1 = {
  mode: "automatic",
  status: "automatic",
  executablePath: null,
  runtimeVersion: null,
  message: null,
};
let mockHermesRuntimeSelection = { ...automaticHermesSelection };
let mockOperatorPreferences = {
  schemaVersion: 1 as const,
  ownerPubkey: MOCK_IDENTITY_PUBKEY,
  defaultRuntimeTarget: null as
    | null
    | { kind: "managed"; runtimeId: "codex" | "claude" }
    | { kind: "native"; runtime: "hermes" | "openclaw" },
  runtimeConfirmed: false,
  lucaEnabled: true,
  updatedAt: new Date().toISOString(),
};
let mockResidentCapabilitySettings = {
  householdDefault: "standard" as "restricted" | "standard" | "full",
  residentAccess: {} as Record<string, "restricted" | "standard" | "full">,
  grants: [] as Array<{
    grantId: string;
    residentPubkey: string;
    capability: string;
    resource: { kind: string; resourceRef: string; displayName: string };
    createdAt: string;
    revokedAt: string | null;
  }>,
  rules: [] as MockPermissionRuleSeed[],
};

/** The same family names `known_acp_runtime` reports on the native side. */
function mockRuntimeFamily(agentCommand: string | null): string {
  const command = (agentCommand ?? "").toLowerCase();
  if (command.includes("claude")) return "claude_code";
  if (command.includes("codex")) return "codex";
  if (command.includes("openclaw")) return "openclaw";
  if (command.includes("hermes")) return "hermes";
  return "unknown";
}

function resetMockResidentCapabilitySettings(config?: E2eConfig) {
  mockResidentCapabilitySettings = {
    householdDefault: "standard",
    residentAccess: {},
    grants: [],
    rules: (config?.mock?.permissionRules ?? []).map((rule) => ({
      protocol: "luca.permission.rule.v1" as const,
      effect: "allow" as const,
      created_at: "2026-09-16T04:00:00Z",
      revoked_at: null,
      last_used_at: null,
      use_count: 0,
      ...rule,
    })),
  };
}
type MockNativeProvisioningTransaction = {
  schemaVersion: 1;
  transactionId: string;
  ownerPubkey: string;
  runtime: "hermes" | "openclaw";
  mode: string;
  intendedSlug: string;
  requestHash: string;
  sourceHash: string | null;
  personaId: string | null;
  reservedResidentPubkey: string | null;
  nativeSemanticHash: string | null;
  status: string;
  errorCode: string | null;
  recoveryAction: string | null;
  createdAt: string;
  updatedAt: string;
};
const mockNativeProvisioningTransactions: MockNativeProvisioningTransaction[] =
  [];

async function handleInstallAcpRuntime(
  args: {
    runtimeId?: string;
  },
  config: E2eConfig | undefined,
): Promise<RawInstallRuntimeResult> {
  const delayMs = config?.mock?.installAcpRuntimeDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }
  const sequence = config?.mock?.installAcpRuntimeResults;
  if (sequence && sequence.length > 0) {
    const idx = Math.min(installCallCount, sequence.length - 1);
    installCallCount++;
    const result = sequence[idx];
    if (result.success) mockInstallCompleted = true;
    return result;
  }
  const configured = config?.mock?.installAcpRuntimeResult;
  if (configured) {
    if (configured.success) mockInstallCompleted = true;
    return configured;
  }
  mockInstallCompleted = true;
  return {
    success: true,
    steps: [
      {
        step: "adapter",
        command: `mock install ${args.runtimeId ?? "unknown"}`,
        success: true,
        stdout: "mock: installed successfully",
        stderr: "",
        exit_code: 0,
      },
    ],
    restarted_count: 0,
    failed_restart_count: 0,
  };
}

async function handleDiscoverManagedAgentPrereqs(
  args: {
    input?: {
      acpCommand?: string;
      mcpCommand?: string;
    };
  },
  config: E2eConfig | undefined,
): Promise<RawManagedAgentPrereqs> {
  const configuredPrereqs = config?.mock?.managedAgentPrereqs;

  return {
    acp: {
      command:
        configuredPrereqs?.acp?.command ?? args.input?.acpCommand ?? "buzz-acp",
      resolved_path:
        configuredPrereqs?.acp?.resolvedPath ??
        "/Users/wesb/dev/buzz/target/debug/buzz-acp",
      available: configuredPrereqs?.acp?.available ?? true,
    },
    mcp: {
      command: configuredPrereqs?.mcp?.command ?? args.input?.mcpCommand ?? "",
      resolved_path: configuredPrereqs?.mcp?.resolvedPath ?? "",
      available: configuredPrereqs?.mcp?.available ?? true,
    },
  };
}

async function handleListManagedAgents(
  config: E2eConfig | undefined,
): Promise<RawManagedAgent[]> {
  await delayAgentList(config);
  const injectedFailure = config?.mock?.managedAgentListErrors?.shift();
  if (injectedFailure) throw new Error(injectedFailure);
  return mockManagedAgents.map(cloneManagedAgent);
}

function isAgentMemoryListing(
  value: RawAgentMemoryListing | Record<string, RawAgentMemoryListing>,
): value is RawAgentMemoryListing {
  return (
    "memories" in value &&
    Array.isArray(value.memories) &&
    "truncated" in value &&
    "fetchedAt" in value
  );
}

async function handleGetAgentMemory(
  args: { agentPubkey?: string },
  config: E2eConfig | undefined,
): Promise<RawAgentMemoryListing> {
  const pubkey = args.agentPubkey?.toLowerCase();
  if (!pubkey) {
    throw new Error("mock get_agent_memory: missing agent pubkey");
  }

  const isManagedAgent = mockManagedAgents.some(
    (agent) => agent.pubkey.toLowerCase() === pubkey,
  );
  if (!isManagedAgent) {
    throw new Error(`mock get_agent_memory: unmanaged agent ${pubkey}`);
  }

  const configuredMemory = config?.mock?.agentMemory;
  if (!configuredMemory) {
    return {
      core: null,
      memories: [],
      truncated: false,
      fetchedAt: Math.floor(Date.now() / 1000),
    };
  }

  if (isAgentMemoryListing(configuredMemory)) {
    return cloneAgentMemoryListing(configuredMemory);
  }

  const listing =
    configuredMemory[pubkey] ?? configuredMemory[args.agentPubkey ?? ""];
  return listing
    ? cloneAgentMemoryListing(listing)
    : {
        core: null,
        memories: [],
        truncated: false,
        fetchedAt: Math.floor(Date.now() / 1000),
      };
}

async function handleListPersonas(): Promise<RawPersona[]> {
  return mockPersonas.map((persona) => ({ ...persona }));
}

type PersonaBehaviorInput = {
  respondTo?: "owner-only" | "allowlist" | "anyone";
  respondToAllowlist?: string[];
  parallelism?: number;
};

/** Mirrors `apply_persona_behavior`: replace all four as a unit. */
function applyMockPersonaBehavior(
  persona: RawPersona,
  behavior: PersonaBehaviorInput | undefined,
) {
  if (behavior === undefined) {
    return;
  }
  persona.respond_to = behavior.respondTo ?? null;
  persona.respond_to_allowlist =
    behavior.respondTo === "allowlist"
      ? [...(behavior.respondToAllowlist ?? [])]
      : [];
  persona.parallelism = behavior.parallelism ?? null;
}

async function handleCreatePersona(args: {
  input: {
    displayName: string;
    avatarUrl?: string;
    systemPrompt: string;
    runtime?: string;
    model?: string;
    provider?: string;
    envVars?: Record<string, string>;
    behavior?: PersonaBehaviorInput;
  };
}): Promise<RawPersona> {
  const now = new Date().toISOString();
  const persona: RawPersona = {
    id: crypto.randomUUID(),
    display_name: args.input.displayName.trim(),
    avatar_url: args.input.avatarUrl?.trim() || null,
    system_prompt: args.input.systemPrompt.trim(),
    runtime: args.input.runtime?.trim() || null,
    model: args.input.model?.trim() || null,
    provider: args.input.provider?.trim() || null,
    is_builtin: false,
    is_active: true,
    source_team: null,
    env_vars: { ...(args.input.envVars ?? {}) },
    created_at: now,
    updated_at: now,
  };
  applyMockPersonaBehavior(persona, args.input.behavior);
  mockPersonas.push(persona);
  return { ...persona };
}

async function handleUpdatePersona(args: {
  input: {
    id: string;
    displayName: string;
    avatarUrl?: string;
    systemPrompt: string;
    runtime?: string;
    model?: string;
    provider?: string;
    envVars?: Record<string, string>;
    behavior?: PersonaBehaviorInput;
  };
}): Promise<RawPersona> {
  const persona = mockPersonas.find(
    (candidate) => candidate.id === args.input.id,
  );
  if (!persona) {
    throw new Error(`agent ${args.input.id} not found`);
  }
  persona.display_name = args.input.displayName.trim();
  persona.avatar_url = args.input.avatarUrl?.trim() || null;
  persona.system_prompt = args.input.systemPrompt.trim();
  persona.runtime = args.input.runtime?.trim() || null;
  persona.model = args.input.model?.trim() || null;
  persona.provider = args.input.provider?.trim() || null;
  if (args.input.envVars !== undefined) {
    // Absent = preserve; present = replace entirely (matches Rust handler).
    persona.env_vars = { ...args.input.envVars };
  }
  applyMockPersonaBehavior(persona, args.input.behavior);
  persona.updated_at = new Date().toISOString();

  return { ...persona };
}

async function handleDeletePersona(args: { id: string }): Promise<void> {
  const persona = mockPersonas.find((candidate) => candidate.id === args.id);
  if (!persona) {
    throw new Error(`agent ${args.id} not found`);
  }
  if (persona.is_builtin) {
    throw new Error("Built-in agents cannot be deleted.");
  }
  if (mockTeams.some((team) => team.persona_ids.includes(args.id))) {
    throw new Error(
      `${persona.display_name} is still referenced by a team. Remove it from those teams first.`,
    );
  }

  mockPersonas = mockPersonas.filter((candidate) => candidate.id !== args.id);
  const now = new Date().toISOString();
  for (const agent of mockManagedAgents) {
    if (agent.persona_id === args.id) {
      agent.persona_id = null;
      agent.updated_at = now;
    }
  }
}

async function handleSetPersonaActive(args: {
  id: string;
  active: boolean;
}): Promise<RawPersona> {
  const persona = mockPersonas.find((candidate) => candidate.id === args.id);
  if (!persona) {
    throw new Error(`agent ${args.id} not found`);
  }
  if (!persona.is_builtin) {
    throw new Error(
      "Only built-in agents can be added to or removed from My Agents.",
    );
  }
  if (
    !args.active &&
    mockManagedAgents.some((agent) => agent.persona_id === args.id)
  ) {
    throw new Error(
      `${persona.display_name} is still assigned to a managed agent. Remove or reassign those agents first.`,
    );
  }
  if (
    !args.active &&
    mockTeams.some((team) => team.persona_ids.includes(args.id))
  ) {
    throw new Error(
      `${persona.display_name} is still referenced by a team. Remove it from those teams first.`,
    );
  }

  persona.is_active = args.active;
  persona.updated_at = new Date().toISOString();
  return { ...persona };
}

function ensureMockPersonaIsActive(personaId: string) {
  const persona = mockPersonas.find((candidate) => candidate.id === personaId);
  if (!persona) {
    throw new Error(`agent ${personaId} not found`);
  }
  if (!persona.is_active) {
    throw new Error(
      `${persona.display_name} is not in My Agents. Choose it from Agent Catalog first.`,
    );
  }
}

function ensureMockPersonaIdsAreActive(personaIds: string[]) {
  for (const personaId of personaIds) {
    ensureMockPersonaIsActive(personaId);
  }
}

async function handleListTeams(): Promise<RawTeam[]> {
  return mockTeams.map((team) => ({
    ...team,
    persona_ids: [...team.persona_ids],
  }));
}

async function handleCreateTeam(args: {
  input: {
    name: string;
    description?: string;
    personaIds: string[];
  };
}): Promise<RawTeam> {
  ensureMockPersonaIdsAreActive(args.input.personaIds);
  const now = new Date().toISOString();
  const team: RawTeam = {
    id: crypto.randomUUID(),
    name: args.input.name.trim(),
    description: args.input.description?.trim() || null,
    persona_ids: [...args.input.personaIds],
    is_builtin: false,
    source_dir: null,
    is_symlink: false,
    symlink_target: null,
    version: null,
    created_at: now,
    updated_at: now,
  };
  mockTeams.push(team);
  return { ...team, persona_ids: [...team.persona_ids] };
}

async function handleUpdateTeam(args: {
  input: {
    id: string;
    name: string;
    description?: string;
    personaIds: string[];
  };
}): Promise<RawTeam> {
  const team = mockTeams.find((candidate) => candidate.id === args.input.id);
  if (!team) {
    throw new Error(`Team ${args.input.id} not found.`);
  }

  ensureMockPersonaIdsAreActive(args.input.personaIds);
  team.name = args.input.name.trim();
  team.description = args.input.description?.trim() || null;
  team.persona_ids = [...args.input.personaIds];
  team.updated_at = new Date().toISOString();

  return { ...team, persona_ids: [...team.persona_ids] };
}

async function handleDeleteTeam(args: { id: string }): Promise<void> {
  const team = mockTeams.find((candidate) => candidate.id === args.id);
  if (team?.is_builtin) {
    throw new Error("Built-in teams cannot be deleted.");
  }
  mockTeams = mockTeams.filter((candidate) => candidate.id !== args.id);
}

async function handleExportTeamToJson(args: { id: string }): Promise<boolean> {
  const team = mockTeams.find((candidate) => candidate.id === args.id);
  if (!team) {
    throw new Error(`Team ${args.id} not found.`);
  }

  const missingPersonaIds = team.persona_ids.filter(
    (personaId) =>
      !mockPersonas.some((candidate) => candidate.id === personaId),
  );
  if (missingPersonaIds.length > 0) {
    throw new Error(
      `Team ${team.name} references missing personas: ${missingPersonaIds.join(", ")}. Repair the team before exporting.`,
    );
  }

  return true;
}

async function handlePickTeamDirectory(): Promise<string | null> {
  return "/Users/dev/agents/new-team";
}

async function handleInstallTeamFromDirectory(args: {
  path: string;
  symlink: boolean;
}): Promise<RawTeam> {
  const now = new Date().toISOString();
  const team: RawTeam = {
    id: crypto.randomUUID(),
    name: "Installed Team",
    description: null,
    persona_ids: [],
    is_builtin: false,
    source_dir: args.path,
    is_symlink: args.symlink,
    symlink_target: args.symlink ? args.path : null,
    version: null,
    created_at: now,
    updated_at: now,
  };
  mockTeams.push(team);
  return { ...team, persona_ids: [...team.persona_ids] };
}

async function handleSyncTeamDirectory(args: { teamId: string }): Promise<{
  personas_added: string[];
  personas_removed: string[];
  personas_updated: string[];
  metadata_changed: boolean;
}> {
  const team = mockTeams.find((candidate) => candidate.id === args.teamId);
  if (!team) {
    throw new Error(`Team ${args.teamId} not found.`);
  }
  return {
    personas_added: [],
    personas_removed: [],
    personas_updated: [],
    metadata_changed: false,
  };
}

async function handleParseTeamFile(): Promise<{
  name: string;
  description: string | null;
  personas: Array<{
    display_name: string;
    system_prompt: string;
    avatar_url: string | null;
  }>;
}> {
  return {
    name: "Imported Team",
    description: null,
    personas: [],
  };
}

async function handleCreateManagedAgent(
  args: {
    input: {
      name: string;
      personaId?: string;
      relayUrl?: string;
      acpCommand?: string;
      agentCommand?: string;
      agentArgs?: string[];
      mcpCommand?: string;
      turnTimeoutSeconds?: number;
      idleTimeoutSeconds?: number;
      maxTurnDurationSeconds?: number;
      parallelism?: number;
      systemPrompt?: string;
      avatarUrl?: string;
      model?: string;
      provider?: string;
      nativeRuntimeBinding?: RuntimeBinding;
      envVars?: Record<string, string>;
      spawnAfterCreate?: boolean;
      startOnAppLaunch?: boolean;
      backend?:
        | { type: "local" }
        | { type: "provider"; id: string; config: Record<string, unknown> };
      respondTo?: "owner-only" | "allowlist" | "anyone";
      respondToAllowlist?: string[];
    };
  },
  config: E2eConfig | undefined,
): Promise<RawCreateManagedAgentResponse> {
  const injectedFailure = config?.mock?.createManagedAgentErrors?.shift();
  if (injectedFailure) throw new Error(injectedFailure);
  const delayMs = config?.mock?.createManagedAgentDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  if (args.input.personaId) {
    ensureMockPersonaIsActive(args.input.personaId);
  }
  // Mint-parity with resolve_mint_behavioral_defaults: an explicit input
  // wins; otherwise the linked definition's stored quad applies (mode+list
  // travel together); otherwise the schema default.
  const linkedPersona = args.input.personaId
    ? (mockPersonas.find((persona) => persona.id === args.input.personaId) ??
      null)
    : null;
  const mintRespondTo =
    args.input.respondTo ??
    (linkedPersona?.respond_to as RawManagedAgent["respond_to"] | null) ??
    "owner-only";
  const mintRespondToAllowlist =
    args.input.respondTo !== undefined
      ? (args.input.respondToAllowlist ?? [])
      : (linkedPersona?.respond_to_allowlist ?? []);
  const mintParallelism =
    args.input.parallelism ?? linkedPersona?.parallelism ?? 1;
  const personaAvatarUrl =
    args.input.personaId === undefined
      ? null
      : (mockPersonas.find((persona) => persona.id === args.input.personaId)
          ?.avatar_url ?? null);
  const avatarUrl = args.input.avatarUrl?.trim() || personaAvatarUrl;
  const name = args.input.name.trim();
  const now = new Date().toISOString();
  const pubkey = crypto
    .randomUUID()
    .replace(/-/g, "")
    .padEnd(64, "0")
    .slice(0, 64);
  const agentCommand = args.input.agentCommand ?? "buzz-agent";
  const agentArgs =
    args.input.agentArgs && args.input.agentArgs.length > 0
      ? [...args.input.agentArgs]
      : agentCommand === "goose"
        ? ["acp"]
        : [];
  const managedAgent: MockManagedAgent = {
    pubkey,
    name,
    persona_id: args.input.personaId ?? null,
    relay_url: args.input.relayUrl ?? DEFAULT_RELAY_WS_URL,
    acp_command: args.input.acpCommand ?? "buzz-acp",
    agent_command: agentCommand,
    agent_args: agentArgs,
    mcp_command: args.input.mcpCommand ?? "",
    turn_timeout_seconds: args.input.turnTimeoutSeconds ?? 320,
    idle_timeout_seconds: args.input.idleTimeoutSeconds ?? null,
    max_turn_duration_seconds: args.input.maxTurnDurationSeconds ?? null,
    parallelism: mintParallelism,
    system_prompt: args.input.systemPrompt?.trim() || null,
    avatar_url: avatarUrl,
    model: args.input.model?.trim() || linkedPersona?.model || null,
    provider: args.input.provider?.trim() || linkedPersona?.provider || null,
    native_runtime_binding: args.input.nativeRuntimeBinding ?? null,
    env_vars: { ...(args.input.envVars ?? {}) },
    status: args.input.spawnAfterCreate ? "running" : "stopped",
    waking:
      !args.input.spawnAfterCreate &&
      Boolean(window.__BUZZ_E2E_LUCA_RESIDENT_WAKES_AFTER_CREATE__),
    pid: args.input.spawnAfterCreate ? 42000 + mockManagedAgents.length : null,
    created_at: now,
    updated_at: now,
    last_started_at: args.input.spawnAfterCreate ? now : null,
    last_stopped_at: null,
    last_exit_code: null,
    last_error: null,
    last_error_code: null,
    log_path: `/tmp/mock-agent-${pubkey}.log`,
    start_on_app_launch: args.input.startOnAppLaunch ?? true,
    auto_restart_on_config_change: true,
    backend: args.input.backend ?? { type: "local" as const },
    backend_agent_id: null,
    respond_to: mintRespondTo,
    respond_to_allowlist: [...mintRespondToAllowlist],
    private_key_nsec: `nsec1mock${pubkey.slice(0, 20)}`,
    log_lines: [
      `buzz-acp starting: relay=${args.input.relayUrl ?? DEFAULT_RELAY_WS_URL} agent_pubkey=${pubkey} parallelism=${mintParallelism}`,
      args.input.systemPrompt?.trim()
        ? `system prompt override configured (${args.input.systemPrompt.trim().length} chars)`
        : "system prompt override not set",
      args.input.spawnAfterCreate
        ? "connected to relay at ws://localhost:3000"
        : "profile created; harness not started",
    ],
  };

  mockManagedAgents.unshift(managedAgent);
  applyMockDisplayName(pubkey, name);
  mockAgentPubkeys.add(pubkey);
  mockProfiles.set(pubkey, {
    pubkey,
    display_name: name,
    avatar_url: avatarUrl,
    about: args.input.systemPrompt?.trim() || null,
    nip05_handle: null,
    owner_pubkey: MOCK_IDENTITY_PUBKEY,
    is_agent: true,
    has_profile_event: true,
  });
  syncMockRelayAgentsFromManagedAgents();

  return {
    agent: cloneManagedAgent(managedAgent),
    private_key_nsec: managedAgent.private_key_nsec ?? "",
    profile_sync_error: null,
    spawn_error: null,
  };
}

async function handleCreateLucaResident(
  args: Parameters<typeof handleCreateManagedAgent>[0],
  config: E2eConfig | undefined,
) {
  const delayMs = config?.mock?.createManagedAgentDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  // An import of an agent already on this Mac arrives through this same
  // command, distinguishable only by carrying a native binding. Its own
  // sequence of failures leaves the ship-with residents alone.
  if (args.input.nativeRuntimeBinding) {
    const importDelayMs = config?.mock?.nativeAgentImportDelayMs ?? 0;
    if (importDelayMs > 0) {
      await new Promise((resolve) => window.setTimeout(resolve, importDelayMs));
    }
    const importFailure = config?.mock?.nativeAgentImportErrors?.shift();
    if (importFailure) throw new Error(importFailure);
  }

  const injectedFailure =
    config?.mock?.createManagedAgentErrors?.shift() ??
    window.__BUZZ_E2E_LUCA_RESIDENT_CREATE_ERRORS__?.shift();
  if (injectedFailure) {
    throw injectedFailure;
  }

  const personaId = args.input.personaId?.trim();
  if (personaId) {
    ensureMockPersonaIsActive(personaId);
  }

  const existingResidents = personaId
    ? mockManagedAgents.filter(
        (candidate) => candidate.persona_id === personaId,
      )
    : [];
  if (existingResidents.length > 1) {
    throw {
      message: `persona ${personaId} is linked to multiple residents; repair is required`,
      persistence: "unknown",
    };
  }
  if (existingResidents[0]) {
    return publicResidentCreateResponse(existingResidents[0], true);
  }

  const linkedPersona =
    mockPersonas.find((persona) => persona.id === personaId) ?? null;
  const mintRespondTo =
    args.input.respondTo ??
    (linkedPersona?.respond_to as RawManagedAgent["respond_to"] | null) ??
    "owner-only";
  const mintRespondToAllowlist =
    args.input.respondTo !== undefined
      ? (args.input.respondToAllowlist ?? [])
      : (linkedPersona?.respond_to_allowlist ?? []);
  const mintParallelism =
    args.input.parallelism ?? linkedPersona?.parallelism ?? 1;
  const avatarUrl =
    args.input.avatarUrl?.trim() || linkedPersona?.avatar_url || null;
  const now = new Date().toISOString();
  const pubkey = crypto
    .randomUUID()
    .replace(/-/g, "")
    .padEnd(64, "0")
    .slice(0, 64);
  const agentCommand = args.input.agentCommand ?? "buzz-agent";
  const agentArgs =
    args.input.agentArgs && args.input.agentArgs.length > 0
      ? [...args.input.agentArgs]
      : agentCommand === "goose"
        ? ["acp"]
        : [];

  // This is the renderer-visible test double for the native resident store.
  // It intentionally has no signing-secret field at any point in its lifetime.
  const resident: MockManagedAgent = {
    pubkey,
    name: args.input.name.trim(),
    persona_id: personaId ?? null,
    relay_url: args.input.relayUrl ?? DEFAULT_RELAY_WS_URL,
    acp_command: args.input.acpCommand ?? "buzz-acp",
    agent_command: agentCommand,
    agent_args: agentArgs,
    mcp_command: args.input.mcpCommand ?? "",
    turn_timeout_seconds: args.input.turnTimeoutSeconds ?? 320,
    idle_timeout_seconds: args.input.idleTimeoutSeconds ?? null,
    max_turn_duration_seconds: args.input.maxTurnDurationSeconds ?? null,
    parallelism: mintParallelism,
    system_prompt: args.input.systemPrompt?.trim() || null,
    avatar_url: avatarUrl,
    model: args.input.model?.trim() || linkedPersona?.model || null,
    provider: args.input.provider?.trim() || linkedPersona?.provider || null,
    native_runtime_binding: args.input.nativeRuntimeBinding ?? null,
    env_vars: { ...(args.input.envVars ?? {}) },
    status: args.input.spawnAfterCreate ? "running" : "stopped",
    waking:
      !args.input.spawnAfterCreate &&
      Boolean(window.__BUZZ_E2E_LUCA_RESIDENT_WAKES_AFTER_CREATE__),
    pid: args.input.spawnAfterCreate ? 42000 + mockManagedAgents.length : null,
    created_at: now,
    updated_at: now,
    last_started_at: args.input.spawnAfterCreate ? now : null,
    last_stopped_at: null,
    last_exit_code: null,
    last_error: null,
    last_error_code: null,
    log_path: `/tmp/mock-agent-${pubkey}.log`,
    start_on_app_launch: args.input.startOnAppLaunch ?? true,
    auto_restart_on_config_change: true,
    backend: args.input.backend ?? { type: "local" as const },
    backend_agent_id: null,
    respond_to: mintRespondTo,
    respond_to_allowlist: [...mintRespondToAllowlist],
    log_lines: [
      `buzz-acp starting: relay=${args.input.relayUrl ?? DEFAULT_RELAY_WS_URL} agent_pubkey=${pubkey} parallelism=${mintParallelism}`,
      args.input.systemPrompt?.trim()
        ? `system prompt override configured (${args.input.systemPrompt.trim().length} chars)`
        : "system prompt override not set",
      args.input.spawnAfterCreate
        ? "connected to relay at ws://localhost:3000"
        : "profile created; harness not started",
    ],
  };

  mockManagedAgents.unshift(resident);
  applyMockDisplayName(pubkey, resident.name);
  mockAgentPubkeys.add(pubkey);
  mockProfiles.set(pubkey, {
    pubkey,
    display_name: resident.name,
    avatar_url: avatarUrl,
    about: args.input.systemPrompt?.trim() || null,
    nip05_handle: null,
    owner_pubkey: MOCK_IDENTITY_PUBKEY,
    is_agent: true,
    has_profile_event: true,
  });
  syncMockRelayAgentsFromManagedAgents();
  // Mirrors the real backend, which emits this the moment the record is saved
  // so a resident created from a conversation reaches the rail immediately.
  emitMockAgentsDataChanged();

  return publicResidentCreateResponse(resident, false);
}

/** Invalidate the agents queries through both listener channels. */
function emitMockAgentsDataChanged() {
  window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("agents-data-changed", null);
  for (const cb of tauriEventListeners.get("agents-data-changed") ?? []) {
    cb();
  }
}

function publicResidentCreateResponse(
  resident: MockManagedAgent,
  reused: boolean,
) {
  return {
    resident: {
      residentPubkey: resident.pubkey,
      displayName: resident.name,
      personaId: resident.persona_id,
      runtimeCommand: resident.agent_command,
      providerId: resident.provider ?? null,
      modelId: resident.model,
      status: resident.status,
    },
    profileSyncError: null,
    spawnError: null,
    reused,
    recoveryNotice: null,
  };
}

function mockNativeBinding(
  transaction: MockNativeProvisioningTransaction,
): RuntimeBinding {
  if (transaction.runtime === "hermes") {
    return {
      kind: "hermes",
      schemaVersion: 1,
      profileName: transaction.intendedSlug,
      hermesHome: `/mock/hermes/${transaction.intendedSlug}`,
      executablePath: "/mock/bin/hermes",
      runtimeVersion: "mock-hermes",
    };
  }
  return {
    kind: "openclaw",
    schemaVersion: 1,
    agentId: transaction.intendedSlug,
    executablePath: "/mock/bin/openclaw",
    runtimeVersion: "mock-openclaw",
    gatewayIdentity: "mock-local-gateway",
    gatewayUrlRef: {
      provider: "native_store",
      locator: "mock-gateway-url",
    },
  };
}

async function createMockNativeResident(
  transaction: MockNativeProvisioningTransaction,
  config: E2eConfig | undefined,
) {
  const persona = mockPersonas.find(
    (candidate) => candidate.id === transaction.personaId,
  );
  if (!persona || !transaction.personaId) {
    throw new Error("The native transaction has no linked agent definition.");
  }
  return handleCreateLucaResident(
    {
      input: {
        name: persona.display_name,
        personaId: transaction.personaId,
        agentCommand:
          transaction.runtime === "hermes"
            ? "/mock/bin/hermes"
            : "/mock/bin/openclaw",
        agentArgs: ["acp"],
        nativeRuntimeBinding: mockNativeBinding(transaction),
        spawnAfterCreate: false,
        startOnAppLaunch: true,
      },
    },
    config,
  );
}

function handleListLucaResidents() {
  return {
    schema: "luca.resident-registry.v1",
    residents: mockManagedAgents
      .map((resident) => ({
        residentPubkey: resident.pubkey,
        displayName: resident.name,
        personaId: resident.persona_id,
        runtime: {
          runtimeId: null,
          runtimeCommand: resident.agent_command,
          providerId: resident.provider ?? null,
          modelId: resident.model,
        },
        status: resident.status,
        active: true,
        createdAt: resident.created_at,
        updatedAt: resident.updated_at,
      }))
      .sort((left, right) => left.displayName.localeCompare(right.displayName)),
  };
}

function getMockManagedAgent(pubkey: string): MockManagedAgent {
  const agent = mockManagedAgents.find(
    (candidate) => candidate.pubkey === pubkey,
  );
  if (!agent) {
    throw new Error(`Managed agent ${pubkey} not found.`);
  }

  return agent;
}

function isRelayMeshManagedAgent(agent: MockManagedAgent): boolean {
  return agent.backend.type === "local" && agent.provider === "relay-mesh";
}

async function handleStartManagedAgent(
  args: {
    pubkey: string;
  },
  config?: E2eConfig,
): Promise<RawManagedAgent> {
  const startError = config?.mock?.startManagedAgentErrors?.shift();
  if (startError) {
    throw new Error(startError);
  }

  const agent = getMockManagedAgent(args.pubkey);
  if (isRelayMeshManagedAgent(agent)) {
    // Model the backend start preflight (ensure_relay_mesh_for_record): a
    // saved relay-mesh agent re-resolves a live serve target for its model
    // and only fails when no peer currently serves it.
    const modelId = agent.model ?? "auto";
    const hasLiveTarget =
      mockMeshState.admitted &&
      (modelId === "auto" ||
        mockMeshState.models.some((model) => model.id === modelId));
    if (!hasLiveTarget) {
      throw new Error(
        "Buzz shared compute cannot start because no live member is serving this model.",
      );
    }
  }

  const now = new Date().toISOString();
  if (agent.backend.type === "provider") {
    agent.status = "deployed";
    agent.pid = null;
    agent.backend_agent_id =
      agent.backend_agent_id ?? `mock-provider-${agent.pubkey.slice(0, 12)}`;
  } else {
    agent.status = "running";
    agent.pid = agent.pid ?? 42000 + mockManagedAgents.indexOf(agent);
  }
  agent.updated_at = now;
  agent.last_started_at = now;
  agent.last_error = null;
  agent.last_error_code = null;
  agent.needs_restart = false;
  setMockPresenceStatus(agent.pubkey, "online");
  agent.log_lines.push(
    agent.backend.type === "provider"
      ? `deployed mock provider harness at ${now}`
      : `started mock harness at ${now}`,
  );
  syncMockRelayAgentsFromManagedAgents();
  return cloneManagedAgent(agent);
}

async function handleStopManagedAgent(args: {
  pubkey: string;
}): Promise<RawManagedAgent> {
  const agent = getMockManagedAgent(args.pubkey);
  const now = new Date().toISOString();
  agent.status = "stopped";
  agent.pid = null;
  agent.updated_at = now;
  agent.last_stopped_at = now;
  setMockPresenceStatus(agent.pubkey, "offline");
  agent.log_lines.push(`stopped mock harness at ${now}`);
  syncMockRelayAgentsFromManagedAgents();
  return cloneManagedAgent(agent);
}

async function handleDeleteManagedAgent(args: {
  pubkey: string;
  forceRemoteDelete?: boolean | null;
}): Promise<void> {
  // Model the backend invariant: reject deletion of deployed remote agents
  // unless force_remote_delete is true.
  const agent = mockManagedAgents.find((a) => a.pubkey === args.pubkey);
  if (
    agent &&
    agent.backend.type === "provider" &&
    agent.backend_agent_id != null &&
    !args.forceRemoteDelete
  ) {
    throw new Error(
      "cannot delete a deployed remote agent without force_remote_delete: true",
    );
  }
  mockManagedAgents = mockManagedAgents.filter(
    (candidate) => candidate.pubkey !== args.pubkey,
  );
  syncMockRelayAgentsFromManagedAgents();
}

async function handleSetManagedAgentStartOnAppLaunch(args: {
  pubkey: string;
  startOnAppLaunch: boolean;
}): Promise<RawManagedAgent> {
  const agent = getMockManagedAgent(args.pubkey);
  agent.start_on_app_launch = args.startOnAppLaunch;
  agent.updated_at = new Date().toISOString();
  return cloneManagedAgent(agent);
}

async function handleSetManagedAgentAutoRestart(args: {
  pubkey: string;
  autoRestartOnConfigChange: boolean;
}): Promise<RawManagedAgent> {
  const agent = getMockManagedAgent(args.pubkey);
  agent.auto_restart_on_config_change = args.autoRestartOnConfigChange;
  agent.updated_at = new Date().toISOString();
  return cloneManagedAgent(agent);
}

async function handleGetManagedAgentLog(args: {
  pubkey: string;
  lineCount?: number;
}): Promise<RawManagedAgentLog> {
  const agent = getMockManagedAgent(args.pubkey);
  const count = args.lineCount ?? 120;
  return {
    content: agent.log_lines.slice(-count).join("\n"),
    log_path: agent.log_path,
  };
}

async function handleUpdateManagedAgent(args: {
  input: {
    pubkey: string;
    name?: string;
    agentCommand?: string;
    model?: string | null;
    provider?: string | null;
    systemPrompt?: string | null;
    envVars?: Record<string, string>;
    respondTo?: "owner-only" | "allowlist" | "anyone";
    respondToAllowlist?: string[];
  };
}): Promise<{ agent: RawManagedAgent; profile_sync_error: string | null }> {
  const agent = getMockManagedAgent(args.input.pubkey);
  if (args.input.name !== undefined) {
    agent.name = args.input.name;
  }
  if (args.input.agentCommand !== undefined) {
    agent.agent_command = args.input.agentCommand;
    agent.needs_restart = agent.status === "running";
  }
  if (args.input.model !== undefined) {
    agent.model = args.input.model;
    agent.needs_restart = agent.status === "running";
  }
  if (args.input.provider !== undefined) {
    agent.provider = args.input.provider;
    agent.needs_restart = agent.status === "running";
  }
  if (args.input.systemPrompt !== undefined) {
    agent.system_prompt = args.input.systemPrompt;
  }
  if (args.input.envVars !== undefined) {
    agent.env_vars = { ...args.input.envVars };
  }
  if (args.input.respondTo !== undefined) {
    agent.respond_to = args.input.respondTo;
  }
  if (args.input.respondToAllowlist !== undefined) {
    agent.respond_to_allowlist = args.input.respondToAllowlist;
  }
  agent.updated_at = new Date().toISOString();
  return { agent: cloneManagedAgent(agent), profile_sync_error: null };
}

async function handleSearchMessages(
  args: {
    q: string;
    limit?: number;
  },
  config: E2eConfig | undefined,
): Promise<RawSearchResponse> {
  const identity = getIdentity(config);
  if (!identity) {
    const query = args.q.trim().toLowerCase();
    const limit = args.limit ?? 20;
    const now = Math.floor(Date.now() / 1000);

    const mockHits: RawSearchHit[] = [
      {
        event_id: "mock-general-welcome",
        content: "Welcome to #general",
        kind: 9,
        pubkey: DEFAULT_MOCK_IDENTITY.pubkey,
        channel_id: "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50",
        channel_name: "general",
        created_at: now - 60,
        score: 8.5,
      },
      {
        event_id: "mock-engineering-shipped",
        content: "Engineering shipped the desktop build.",
        kind: 9,
        pubkey:
          "bb22a5299220cad76ffd46190ccbeede8ab5dc260faa28b6e5a2cb31b9aff260",
        channel_id: "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9",
        channel_name: "engineering",
        created_at: now - 42 * 60,
        score: 7.2,
      },
      {
        event_id: "mock-design-critique",
        content: "Design critique notes for the browse flow.",
        kind: 9,
        pubkey:
          "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
        channel_id: "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e",
        channel_name: "design",
        created_at: now - 75 * 60,
        score: 6.6,
      },
      {
        event_id: "mock-forum-release-thread",
        content: "Release checklist: async feedback thread.",
        kind: 45001,
        pubkey:
          "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
        channel_id: "a27e1ee9-76a6-5bdf-a5d5-1d85610dad11",
        channel_name: "watercooler",
        created_at: now - 90 * 60,
        score: 5.8,
      },
      {
        event_id: "mock-forum-release-reply",
        content: "Looks good to me. We should ship it.",
        kind: 45003,
        pubkey: ALICE_PUBKEY,
        channel_id: "a27e1ee9-76a6-5bdf-a5d5-1d85610dad11",
        channel_name: "watercooler",
        created_at: now - 80 * 60,
        score: 5.2,
      },
    ];
    for (const [channelId, events] of mockMessages) {
      const channel = mockChannels.find(
        (candidate) => candidate.id === channelId,
      );
      for (const event of events) {
        mockHits.push({
          event_id: event.id,
          content: event.content,
          kind: event.kind,
          pubkey: event.pubkey,
          channel_id: channelId,
          channel_name: channel?.name ?? null,
          created_at: event.created_at,
          score: 1,
        });
      }
    }

    const hits = mockHits
      .filter((hit) => {
        if (!query) {
          return true;
        }

        return (
          hit.content.toLowerCase().includes(query) ||
          (hit.channel_name?.toLowerCase().includes(query) ?? false)
        );
      })
      .slice(0, limit);

    return {
      hits,
      found: hits.length,
    };
  }

  // NIP-50 search via POST /query
  const limit = args.limit ?? 20;
  const events = await relayQuery(config, [
    { kinds: [9, 40002], search: args.q, limit },
  ]);
  const hits = events.map((ev) => ({
    event_id: ev.id ?? "",
    pubkey: ev.pubkey ?? "",
    content: ev.content ?? "",
    created_at: ev.created_at ?? 0,
    kind: ev.kind ?? 9,
    tags: ev.tags ?? [],
    sig: ev.sig ?? "",
    channel_id:
      ((ev.tags ?? []) as string[][]).find((t) => t[0] === "h")?.[1] ?? null,
    channel_name: null,
    score: 1.0,
  }));
  return { hits, found: hits.length };
}

/**
 * Descriptors returned by the mocked upload commands. A spec can override via
 * `MockBridgeOptions.uploadDescriptors`; otherwise we return a single generic
 * PDF so the file-attachment flow (chip → send → FileCard) can be exercised
 * out of the box.
 */
async function resolveMockUploadDescriptors(
  config: E2eConfig | undefined,
): Promise<RawBlobDescriptor[]> {
  const delayMs = config?.mock?.uploadDelayMs ?? 0;
  if (delayMs > 0) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }

  const configured = config?.mock?.uploadDescriptors;
  // `undefined` means "not configured" → default PDF. An explicit `[]` is a
  // valid override (e.g. modelling a picker cancel / no-files-selected), so it
  // must pass through rather than fall back to the default.
  if (configured !== undefined) return configured;
  return [
    {
      url: `https://mock.relay/media/${"a".repeat(64)}.pdf`,
      sha256: "a".repeat(64),
      size: 12345,
      type: "application/pdf",
      uploaded: Math.floor(Date.now() / 1000),
      filename: "quarterly-report.pdf",
    },
  ];
}

async function handleSendChannelMessage(
  args: {
    channelId: string;
    content: string;
    parentEventId?: string | null;
    kind?: number | null;
    mentionPubkeys?: string[];
    mediaTags?: string[][] | null;
    emojiTags?: string[][] | null;
    managedAudience?: unknown;
    responseSurface?: "timeline" | "thread" | null;
  },
  config: E2eConfig | undefined,
): Promise<RawSendChannelMessageResponse> {
  const kind = args.kind ?? 9;
  const sendMessageDelayMs = config?.mock?.sendMessageDelayMs ?? 0;
  if (sendMessageDelayMs > 0) {
    await new Promise((resolve) =>
      window.setTimeout(resolve, sendMessageDelayMs),
    );
  }
  const commandError = config?.mock?.sendChannelMessageErrors?.shift();
  if (commandError) throw new Error(commandError);

  // NIP-92 imeta attachments. The real relay echoes these back on the stored
  // event; mirror that here so attachment renderers (FileCard, images, video)
  // have the imeta tags they key on. `null`/empty → no extra tags.
  const mediaTags = args.mediaTags ?? [];
  // NIP-30 custom-emoji tags ride their own validated arg server-side; the
  // relay echoes them back on the stored event too, so mirror that here so the
  // emoji renderer keeps resolving `:shortcode:` after the round-trip.
  const emojiTags = args.emojiTags ?? [];
  // Both kinds end up on the stored event's tag set, just like the real relay.
  const extraTags = [
    ...mediaTags,
    ...emojiTags,
    ...(args.parentEventId && args.responseSurface === "timeline"
      ? [["broadcast", "1"]]
      : []),
  ];
  const identity = getIdentity(config);
  if (!identity) {
    const createdAt = Math.floor(Date.now() / 1000);
    const mockPubkey = getMockMemberPubkey(config);

    if (!args.parentEventId) {
      const event = createMockEvent(kind, args.content, [
        ...buildTopLevelMessageTags(
          args.channelId,
          args.mentionPubkeys,
          mockPubkey,
        ),
        ...extraTags,
      ]);
      window.__BUZZ_E2E_SIGNED_EVENTS__?.push({
        content: event.content,
        kind: event.kind,
        tags: event.tags,
      });
      recordMockMessage(args.channelId, event);
      emitMockLiveEvent(args.channelId, event);

      return {
        event_id: event.id,
        parent_event_id: null,
        root_event_id: null,
        depth: 0,
        created_at: createdAt,
      };
    }

    const history = getMockMessageStore(args.channelId);
    const parentEvent = history.find(
      (event) => event.id === args.parentEventId,
    );
    const parentThread = parentEvent
      ? getThreadReferenceFromTags(parentEvent.tags)
      : {
          parentEventId: null,
          rootEventId: null,
        };
    const rootEventId = parentThread.rootEventId ?? args.parentEventId;
    const depth = parentEvent
      ? (() => {
          let currentEvent: RelayEvent | undefined = parentEvent;
          let nextDepth = 1;

          while (currentEvent) {
            const reference = getThreadReferenceFromTags(currentEvent.tags);
            if (!reference.parentEventId) {
              return nextDepth;
            }

            nextDepth += 1;
            currentEvent = history.find(
              (event) => event.id === reference.parentEventId,
            );
          }

          return nextDepth;
        })()
      : 1;

    const event: RelayEvent = {
      id: mockEventId(),
      pubkey: mockPubkey,
      created_at: createdAt,
      kind,
      tags: [
        ...buildReplyMessageTags(
          args.channelId,
          mockPubkey,
          args.parentEventId,
          rootEventId,
          args.mentionPubkeys,
        ),
        ...extraTags,
      ],
      content: args.content.trim(),
      sig: "mocksig".repeat(20).slice(0, 128),
    };

    window.__BUZZ_E2E_SIGNED_EVENTS__?.push({
      content: event.content,
      kind: event.kind,
      tags: event.tags,
    });
    recordMockMessage(args.channelId, event);
    emitMockLiveEvent(args.channelId, event);

    return {
      event_id: event.id,
      parent_event_id: args.parentEventId,
      root_event_id: rootEventId,
      depth,
      created_at: createdAt,
    };
  }

  const relayIdentity = getRelayIdentity(config);
  const tags = args.parentEventId
    ? buildReplyMessageTags(
        args.channelId,
        relayIdentity.pubkey,
        args.parentEventId,
        args.parentEventId,
        args.mentionPubkeys,
      )
    : buildTopLevelMessageTags(
        args.channelId,
        args.mentionPubkeys,
        relayIdentity.pubkey,
      );

  const result = await submitSignedEvent(config, {
    kind,
    content: args.content.trim(),
    tags: [...tags, ...extraTags],
  });

  return {
    event_id: result.event_id,
    parent_event_id: args.parentEventId ?? null,
    root_event_id: args.parentEventId ?? null,
    depth: args.parentEventId ? 1 : 0,
    created_at: Math.floor(Date.now() / 1000),
  };
}

async function handleSendManagedAgentChannelMessage(
  args: {
    agentPubkey: string;
    channelId: string;
    content: string;
    marker?: string | null;
    markerScope?: "agent" | "channel" | null;
    mentionPubkeys?: string[] | null;
    parentEventId?: string | null;
    additionalMarkers?: string[] | null;
  },
  _config: E2eConfig | undefined,
): Promise<RawSendChannelMessageResponse> {
  const agent = getMockManagedAgent(args.agentPubkey);
  const marker = args.marker?.trim();
  if (marker) {
    const existing = getMockMessageStore(args.channelId).find(
      (event) =>
        (args.markerScope === "channel" || event.pubkey === agent.pubkey) &&
        event.tags.some((tag) => tag[0] === "client" && tag[1] === marker),
    );
    if (existing) {
      return {
        event_id: existing.id,
        parent_event_id: args.parentEventId ?? null,
        root_event_id: args.parentEventId ?? null,
        depth: args.parentEventId ? 1 : 0,
        created_at: existing.created_at,
      };
    }
  }

  const createdAt = Math.floor(Date.now() / 1000);
  const tags = args.parentEventId
    ? buildReplyMessageTags(
        args.channelId,
        agent.pubkey,
        args.parentEventId,
        args.parentEventId,
        args.mentionPubkeys ?? undefined,
      )
    : buildTopLevelMessageTags(
        args.channelId,
        args.mentionPubkeys ?? undefined,
        agent.pubkey,
      );
  for (const clientMarker of [marker, ...(args.additionalMarkers ?? [])]) {
    if (clientMarker?.trim()) tags.push(["client", clientMarker.trim()]);
  }
  const event = createMockEvent(
    9,
    args.content.trim(),
    tags,
    agent.pubkey,
    createdAt,
  );
  recordMockMessage(args.channelId, event);
  emitMockLiveEvent(args.channelId, event);

  return {
    event_id: event.id,
    parent_event_id: args.parentEventId ?? null,
    root_event_id: args.parentEventId ?? null,
    depth: args.parentEventId ? 1 : 0,
    created_at: createdAt,
  };
}

/**
 * Mock the `delete_message` Tauri command. Removes the event from the
 * in-memory mock store so the query-cache invalidation in
 * `useDeleteMessageMutation.onSuccess` (which filters by eventId) finds
 * nothing to keep, and the row disappears from the timeline.
 */
function handleDeleteMessage(args: {
  channelId: string;
  eventId: string;
}): void {
  const history = mockMessages.get(args.channelId);
  if (history) {
    const index = history.findIndex((ev) => ev.id === args.eventId);
    if (index !== -1) history.splice(index, 1);
  }
}

/**
 * Mock the `edit_message` Tauri command. Mirrors the real Rust command
 * (`build_message_edit`): emit a kind:40003 edit event carrying `["e", target]`
 * plus the new content, media (imeta) tags, and NIP-30 emoji tags. The timeline
 * (`formatTimelineMessages`) scans for these edit events and overlays the new
 * content + media/emoji tags onto the original via `applyEditTagOverlay`, so
 * recording + emitting the edit event is all the bridge needs to do — the same
 * path the real relay drives. `null`/empty tag args → no extra tags.
 */
async function handleEditMessage(
  args: {
    channelId: string;
    eventId: string;
    content: string;
    mediaTags?: string[][] | null;
    emojiTags?: string[][] | null;
  },
  config: E2eConfig | undefined,
): Promise<void> {
  const mediaTags = args.mediaTags ?? [];
  const emojiTags = args.emojiTags ?? [];
  const extraTags = [...mediaTags, ...emojiTags];
  const tags = [["h", args.channelId], ["e", args.eventId], ...extraTags];
  const content = args.content.trim();
  const identity = getIdentity(config);

  if (!identity) {
    const editEvent = createMockEvent(
      KIND_STREAM_MESSAGE_EDIT,
      content,
      tags,
      getMockMemberPubkey(config),
    );
    recordMockMessage(args.channelId, editEvent);
    emitMockLiveEvent(args.channelId, editEvent);
    return;
  }

  await submitSignedEvent(config, {
    kind: KIND_STREAM_MESSAGE_EDIT,
    content,
    tags,
  });
}

/** Locate the channel a stored mock event lives in (reactions carry no channel arg). */
function findMockEventChannel(eventId: string): string | undefined {
  for (const [channelId, events] of mockMessages) {
    if (events.some((event) => event.id === eventId)) {
      return channelId;
    }
  }
  return undefined;
}

/**
 * Mock the `add_reaction` Tauri command. Mirrors the real Rust command: a
 * kind:7 whose content is the emoji, plus — for a custom emoji — the NIP-30
 * `["emoji", shortcode, url]` tag (shortcode normalized to match the relay).
 * Recorded into the target's channel store and emitted live so the timeline's
 * reaction aggregation renders the pill (the channel subscription includes
 * kind:7). Unicode reactions carry no emoji tag, like the real command.
 */
async function handleAddReaction(
  args: { eventId: string; emoji: string; emojiUrl?: string | null },
  config: E2eConfig | undefined,
): Promise<void> {
  const channelId = findMockEventChannel(args.eventId);
  if (!channelId) {
    throw new Error(`mock add_reaction: unknown target event ${args.eventId}`);
  }

  const emoji = args.emoji.trim();
  // Real add_reaction events carry only the target `e` tag. Channel live
  // subscriptions already know which channel matched and restore that context
  // before merging the event into the timeline cache.
  const tags: string[][] = [["e", args.eventId]];
  if (args.emojiUrl) {
    const shortcode = emoji.replace(/^:+/, "").replace(/:+$/, "").toLowerCase();
    tags.push(["emoji", shortcode, args.emojiUrl]);
  }

  const event = createMockEvent(
    KIND_REACTION,
    emoji,
    tags,
    getMockMemberPubkey(config),
    Math.floor(Date.now() / 1000),
    // 64-hex id so the kind:5 deletion emitted by remove_reaction is accepted
    // by the timeline (getDeletionTargets requires a 64-hex `e` tag).
    mockEventId(),
  );
  recordMockMessage(channelId, event);
  emitMockLiveEvent(channelId, event);
}

/**
 * Mock the `remove_reaction` Tauri command. Finds the active member's own
 * kind:7 for this target+emoji, removes it from the store, and emits a kind:5
 * deletion so the timeline drops the reaction (the real command deletes via a
 * kind:5 too).
 */
async function handleRemoveReaction(
  args: { eventId: string; emoji: string },
  config: E2eConfig | undefined,
): Promise<void> {
  const channelId = findMockEventChannel(args.eventId);
  if (!channelId) {
    return;
  }

  const myPubkey = getMockMemberPubkey(config).toLowerCase();
  const emoji = args.emoji.trim();
  const store = getMockMessageStore(channelId);
  const reaction = store.find(
    (event) =>
      event.kind === KIND_REACTION &&
      event.pubkey.toLowerCase() === myPubkey &&
      event.content.trim() === emoji &&
      event.tags.some((t) => t[0] === "e" && t[1] === args.eventId),
  );
  if (!reaction) {
    return;
  }

  const index = store.indexOf(reaction);
  store.splice(index, 1);

  const deletion = createMockEvent(
    KIND_DELETION,
    "",
    [["e", reaction.id]],
    getMockMemberPubkey(config),
  );
  recordMockMessage(channelId, deletion);
  emitMockLiveEvent(channelId, deletion);
}

async function handleGetEvent(
  args: {
    eventId: string;
  },
  config: E2eConfig | undefined,
) {
  // Defer/release seam: when __BUZZ_E2E_DEFER_GET_EVENT__ is set to this
  // event's ID, hold this call in the queue until __BUZZ_E2E_RELEASE_GET_EVENT__()
  // is called.  Only the target ID is deferred; all other IDs resolve normally.
  // This keeps ancestor-lookup and context loads from being stalled or counted.
  if (
    window.__BUZZ_E2E_DEFER_GET_EVENT__ &&
    window.__BUZZ_E2E_DEFER_GET_EVENT__ === args.eventId
  ) {
    // Increment the count only for calls that are actually deferred.
    window.__BUZZ_E2E_GET_EVENT_CALL_COUNT__ =
      (window.__BUZZ_E2E_GET_EVENT_CALL_COUNT__ ?? 0) + 1;
    return new Promise<string>((resolve, reject) => {
      deferredGetEventQueue.push({
        resolve,
        reject,
        run: () => resolveGetEvent(args, config),
      });
    });
  }

  return resolveGetEvent(args, config);
}

async function resolveGetEvent(
  args: {
    eventId: string;
  },
  config: E2eConfig | undefined,
) {
  const identity = getIdentity(config);
  if (!identity) {
    // Allow test specs to mark specific event IDs as definitively deleted.
    if (config?.mock?.deletedEventIds?.includes(args.eventId)) {
      throw new Error("event not found");
    }
    const knownEvents: RelayEvent[] = [
      ...Array.from(mockMessages.values()).flat(),
      {
        id: "mock-engineering-shipped",
        pubkey:
          "bb22a5299220cad76ffd46190ccbeede8ab5dc260faa28b6e5a2cb31b9aff260",
        created_at: Math.floor(Date.now() / 1000) - 42 * 60,
        kind: 9,
        tags: [["h", "1c7e1c02-87bb-5e88-b2da-5a7a9432d0c9"]],
        content: "Engineering shipped the desktop build.",
        sig: "mocksig".repeat(20).slice(0, 128),
      },
      {
        id: "mock-design-critique",
        pubkey:
          "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
        created_at: Math.floor(Date.now() / 1000) - 75 * 60,
        kind: 9,
        tags: [["h", "b5e2f8a1-3c44-5912-9e67-4a8d1f2b3c4e"]],
        content: "Design critique notes for the browse flow.",
        sig: "mocksig".repeat(20).slice(0, 128),
      },
      {
        id: "mock-forum-release-thread",
        pubkey:
          "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f",
        created_at: Math.floor(Date.now() / 1000) - 90 * 60,
        kind: 45001,
        tags: [["e", "a27e1ee9-76a6-5bdf-a5d5-1d85610dad11"]],
        content: "Release checklist: async feedback thread.",
        sig: "mocksig".repeat(20).slice(0, 128),
      },
      {
        id: "mock-forum-release-reply",
        pubkey: ALICE_PUBKEY,
        created_at: Math.floor(Date.now() / 1000) - 80 * 60,
        kind: 45003,
        tags: buildReplyMessageTags(
          "a27e1ee9-76a6-5bdf-a5d5-1d85610dad11",
          ALICE_PUBKEY,
          "mock-forum-release-thread",
          "mock-forum-release-thread",
          undefined,
        ),
        content: "Looks good to me. We should ship it.",
        sig: "mocksig".repeat(20).slice(0, 128),
      },
    ];
    const event = knownEvents.find((item) => item.id === args.eventId);
    if (!event) {
      throw new Error(`Event not found: ${args.eventId}`);
    }

    return JSON.stringify(event);
  }

  // Query single event by ID via POST /query
  const events = await relayQuery(config, [{ ids: [args.eventId], limit: 1 }]);
  if (events.length === 0) {
    throw new Error(`Event not found: ${args.eventId}`);
  }
  return JSON.stringify(events[0]);
}

async function connectRealSocket(args: { url?: string; onMessage: unknown }) {
  const wsId = nextSocketId++;
  const ws = new WebSocket(args.url ?? DEFAULT_RELAY_WS_URL);
  const handler = resolveHandler(args.onMessage);

  realSockets.set(wsId, ws);
  ws.addEventListener("message", (event) => {
    handler({
      type: "Text",
      data: event.data,
    });
  });
  ws.addEventListener("close", () => {
    sendWsClose(handler);
    realSockets.delete(wsId);
  });
  ws.addEventListener("error", () => {
    handler({
      type: "Error",
    });
  });

  return await new Promise<number>((resolve) => {
    ws.addEventListener("open", () => resolve(wsId), { once: true });
    ws.addEventListener("error", () => resolve(wsId), { once: true });
  });
}

async function connectMockSocket(args: { onMessage: unknown }) {
  if (mockWebsocketSendMutexWedged) {
    return new Promise<number>(() => {});
  }

  const wsId = nextSocketId++;
  const handler = resolveHandler(args.onMessage);

  mockSockets.set(wsId, {
    handler,
    subscriptions: new Map(),
  });

  window.setTimeout(() => {
    sendWsText(handler, ["AUTH", `mock-challenge-${wsId}`]);
  }, 0);

  return wsId;
}

async function sendToRealSocket(args: {
  id: number;
  message?: {
    type: "Text" | "Close";
    data?: string;
  };
}) {
  const socket = realSockets.get(args.id);
  if (!socket) {
    return;
  }

  if (args.message?.type === "Close") {
    socket.close();
    return;
  }

  if (args.message?.type === "Text") {
    socket.send(args.message.data ?? "");
  }
}

function sendToMockSocket(args: {
  id: number;
  message?: {
    type: "Text" | "Close";
    data?: string;
  };
}) {
  const socket = mockSockets.get(args.id);
  if (
    getConfig()?.mock?.stallWebsocketSends &&
    args.message?.type !== "Close"
  ) {
    mockWebsocketSendMutexWedged = true;
    return new Promise<void>(() => {});
  }

  if (!socket || !args.message) {
    return;
  }

  if (args.message.type === "Close") {
    mockSockets.delete(args.id);
    sendWsClose(socket.handler);
    return;
  }

  if (args.message.type !== "Text" || !args.message.data) {
    return;
  }

  const [type, ...rest] = JSON.parse(args.message.data) as [
    string,
    ...unknown[],
  ];

  if (type === "AUTH") {
    const event = rest[0] as RelayEvent;
    sendWsText(socket.handler, ["OK", event.id, true, ""]);
    return;
  }

  if (type === "REQ") {
    const subId = rest[0] as string;
    const filters = rest.slice(1) as MockFilter[];
    if (
      !filters.every((filter) =>
        isPGatedFilterAuthorized(filter, MOCK_IDENTITY_PUBKEY),
      )
    ) {
      sendWsText(socket.handler, ["CLOSED", subId, P_GATED_REJECTION_MESSAGE]);
      return;
    }

    if (subId.startsWith("live-")) {
      // Collect channel IDs from all filters in the REQ
      const channelIds = new Set<string>();
      const kinds = new Set<number>();
      const ownerPubkeys = new Set<string>();
      for (const f of filters) {
        const cid = f["#h"]?.[0];
        if (cid) channelIds.add(cid);
        for (const kind of f.kinds ?? []) {
          kinds.add(kind);
        }
        for (const p of f["#p"] ?? []) {
          ownerPubkeys.add(p);
        }
      }
      const onlyChannelId =
        channelIds.size === 1
          ? (channelIds.values().next().value as string)
          : undefined;
      if (
        getConfig()?.mock?.closeChannelLiveSubscriptionOnce &&
        !mockClosedChannelLiveSubscription &&
        onlyChannelId &&
        kinds.has(KIND_CHANNEL_THREAD_SUMMARY)
      ) {
        mockClosedChannelLiveSubscription = true;
        sendWsText(socket.handler, ["CLOSED", subId, "rate-limited"]);
        return;
      }
      socket.subscriptions.set(subId, {
        channelId: onlyChannelId ?? GLOBAL_MOCK_SUBSCRIPTION,
        kinds: kinds.size > 0 ? [...kinds] : null,
        ownerPubkeys: [...ownerPubkeys],
      });
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    const filter = rest[1] as MockFilter;
    if (filter.kinds?.includes(13534)) {
      sendWsText(socket.handler, [
        "EVENT",
        subId,
        createMockRelayMembershipEvent(),
      ]);
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    if (filter.kinds?.includes(KIND_EMOJI_SET)) {
      // Honor `authors` so `fetchOwnEmoji` (authors:[me]) sees only the
      // caller's set, while the union fetch (no authors) sees every member's —
      // matching the real relay and the own-vs-community split in the UI.
      const authors = filter.authors?.map((a) => a.toLowerCase());
      for (const emojiEvent of createMockCustomEmojiSetEvents()) {
        if (authors && !authors.includes(emojiEvent.pubkey.toLowerCase())) {
          continue;
        }
        sendWsText(socket.handler, ["EVENT", subId, emojiEvent]);
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    if (filter.kinds?.includes(KIND_USER_STATUS)) {
      for (const statusEvent of filterMockUserStatuses(filter)) {
        sendWsText(socket.handler, ["EVENT", subId, statusEvent]);
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    if (filter.kinds?.includes(KIND_LUCA_EXCHANGE)) {
      // Owner-authored exchange heads. `authors` is honoured because the sync
      // filters on the owner key, exactly as the relay's validator requires.
      const authors = filter.authors?.map((a) => a.toLowerCase());
      for (const exchange of mockExchanges) {
        if (authors && !authors.includes(exchange.record.owner)) continue;
        sendWsText(socket.handler, [
          "EVENT",
          subId,
          mockExchangeHeadEvent(exchange),
        ]);
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    if (filter.kinds?.includes(KIND_EVENT_REMINDER)) {
      const authors = filter.authors?.map((a) => a.toLowerCase());
      for (const event of mockReminderEvents) {
        if (authors && !authors.includes(event.pubkey.toLowerCase())) continue;
        sendWsText(socket.handler, ["EVENT", subId, event]);
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    // Author-scoped history with no channel/repo/reference tag — the
    // provenance read. The real relay answers this across every channel the
    // reader can already see, so the mock walks all channel stores rather
    // than requiring an `#h`. It runs ahead of the project branch because a
    // provenance filter names the NIP-34 kinds too, and that branch would
    // otherwise claim the REQ.
    if (
      filter.authors &&
      filter.authors.length > 0 &&
      !filter["#h"] &&
      !filter["#a"] &&
      !filter["#e"] &&
      !filter.ids
    ) {
      const authors = new Set(
        filter.authors.map((author) => author.toLowerCase()),
      );
      const matched: RelayEvent[] = [];
      for (const events of mockMessages.values()) {
        for (const event of events) {
          if (!authors.has(event.pubkey.toLowerCase())) continue;
          if (filter.kinds && !filter.kinds.includes(event.kind)) continue;
          if (filter.until !== undefined && event.created_at > filter.until) {
            continue;
          }
          if (filter.since !== undefined && event.created_at < filter.since) {
            continue;
          }
          matched.push(event);
        }
      }
      matched.sort((left, right) =>
        right.created_at !== left.created_at
          ? right.created_at - left.created_at
          : right.id.localeCompare(left.id),
      );
      for (const event of matched.slice(0, filter.limit ?? matched.length)) {
        sendWsText(socket.handler, ["EVENT", subId, event]);
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    // Project queries: NIP-34 kinds, or kind:1 comments scoped by repo `a`
    // tag (PR/issue discussions, approvals, review requests).
    if (
      filter.kinds?.some((kind) => MOCK_PROJECT_KINDS.has(kind)) ||
      (filter.kinds?.includes(1) && filter["#a"])
    ) {
      window.__BUZZ_E2E_PROJECT_QUERY_FILTERS__ ??= [];
      window.__BUZZ_E2E_PROJECT_QUERY_FILTERS__.push(filter);
      const rejectedKinds =
        window.__BUZZ_E2E_REJECT_PROJECT_QUERY_KINDS__ ?? [];
      if (filter.kinds?.some((kind) => rejectedKinds.includes(kind))) {
        sendWsText(socket.handler, [
          "CLOSED",
          subId,
          "mock project query failure",
        ]);
        return;
      }
      for (const event of filterMockProjectEvents(filter)) {
        sendWsText(socket.handler, ["EVENT", subId, event]);
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    const channelId = filter["#h"]?.[0];

    if (!channelId) {
      // Aux-backfill filters (reactions/deletions) are `#e`-keyed with no
      // channel tag — serve them across all channel stores like the relay.
      const referencedIds = filter["#e"];
      if (referencedIds && referencedIds.length > 0) {
        const targets = new Set(referencedIds);
        for (const events of mockMessages.values()) {
          for (const event of events) {
            if (filter.kinds && !filter.kinds.includes(event.kind)) {
              continue;
            }
            if (
              event.tags.some(
                (tag) => tag[0] === "e" && tag[1] && targets.has(tag[1]),
              )
            ) {
              sendWsText(socket.handler, ["EVENT", subId, event]);
            }
          }
        }
      }
      sendWsText(socket.handler, ["EOSE", subId]);
      return;
    }

    emitMockHistory(socket, subId, channelId, filter);
    return;
  }

  if (type === "CLOSE") {
    const subId = rest[0] as string;
    socket.subscriptions.delete(subId);
    return;
  }

  if (type === "EVENT") {
    const event = rest[0] as RelayEvent;

    if ([9030, 9031, 9032].includes(event.kind)) {
      const accepted = updateMockRelayMembershipFromAdminEvent(event);
      sendWsText(socket.handler, [
        "OK",
        event.id,
        accepted,
        accepted ? "" : "Invalid relay admin event.",
      ]);
      return;
    }

    if (event.kind === 30078) {
      sendWsText(socket.handler, ["OK", event.id, true, ""]);
      return;
    }

    if (event.kind === KIND_EVENT_REMINDER) {
      // Upsert by d-tag (replaceable event)
      const dTag = event.tags.find((t) => t[0] === "d")?.[1];
      if (dTag) {
        const idx = mockReminderEvents.findIndex(
          (e) =>
            e.pubkey.toLowerCase() === event.pubkey.toLowerCase() &&
            e.tags.some((t) => t[0] === "d" && t[1] === dTag),
        );
        if (idx >= 0) mockReminderEvents.splice(idx, 1);
      }
      mockReminderEvents.push(event);
      sendWsText(socket.handler, ["OK", event.id, true, ""]);
      return;
    }

    if (event.kind === 20001) {
      const status = event.content;
      if (status === "online" || status === "away" || status === "offline") {
        setMockPresenceStatus(event.pubkey, status);
      }
      emitMockGlobalEvent(event);
      sendWsText(socket.handler, ["OK", event.id, true, ""]);
      return;
    }

    if (event.kind === KIND_USER_STATUS) {
      const hasGeneralDTag = event.tags.some(
        (tag) => tag[0] === "d" && tag[1] === "general",
      );
      if (!hasGeneralDTag) {
        sendWsText(socket.handler, [
          "OK",
          event.id,
          false,
          "invalid: user status missing d tag.",
        ]);
        return;
      }

      recordMockUserStatus(event);
      emitMockGlobalEvent(event);
      sendWsText(socket.handler, ["OK", event.id, true, ""]);
      return;
    }

    if (isMockProjectScopedEvent(event)) {
      if (event.pubkey !== DEFAULT_MOCK_IDENTITY.pubkey) {
        sendWsText(socket.handler, [
          "OK",
          event.id,
          false,
          "invalid: event pubkey does not match authenticated identity",
        ]);
        return;
      }
      const rejectionIndex =
        window.__BUZZ_E2E_REJECT_PROJECT_EVENT_KINDS__?.indexOf(event.kind) ??
        -1;
      if (rejectionIndex >= 0) {
        window.__BUZZ_E2E_REJECT_PROJECT_EVENT_KINDS__?.splice(
          rejectionIndex,
          1,
        );
        sendWsText(socket.handler, [
          "OK",
          event.id,
          false,
          "mock project event rejection",
        ]);
        return;
      }
      getMockProjectEventStore().push(event);
      sendWsText(socket.handler, ["OK", event.id, true, ""]);
      return;
    }

    const channelId = getChannelIdFromTags(event.tags);
    if (!channelId) {
      sendWsText(socket.handler, [
        "OK",
        event.id,
        false,
        "Missing channel tag.",
      ]);
      return;
    }

    const sendMessageError =
      event.kind === 9 ? getConfig()?.mock?.sendMessageErrors?.shift() : null;
    if (sendMessageError) {
      sendWsText(socket.handler, ["OK", event.id, false, sendMessageError]);
      return;
    }

    recordMockMessage(channelId, event);
    emitMockLiveEvent(channelId, event);
    sendWsText(socket.handler, ["OK", event.id, true, ""]);
  }
}

function disconnectMockSocket(id: number) {
  const socket = mockSockets.get(id);
  if (!socket) {
    return;
  }

  mockSockets.delete(id);
  sendWsClose(socket.handler);
}

/**
 * The window label this document would carry natively.
 *
 * A page booted with `?window=popout&channel=<id>` IS the pop-out for that
 * conversation, and Rust labels it `popout-<id>`. Mirroring that here keeps
 * `getCurrentWindow().label` truthful in the harness, so anything scoped by
 * label behaves the way it will in the app.
 */
function mockCurrentWindowLabel(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const channelId = params.get("channel");
    if (params.get("window") === "popout" && channelId) {
      return `popout-${channelId}`;
    }
  } catch {
    // An unparseable URL is the main window, same as production.
  }
  return "main";
}

export function maybeInstallE2eTauriMocks() {
  if (installed) {
    return;
  }

  const config = getConfig();
  if (!config) {
    return;
  }

  mockClosedChannelLiveSubscription = false;
  mockGlobalAgentConfig = config.mock?.globalAgentConfig
    ? { ...config.mock.globalAgentConfig }
    : null;
  mockHermesRuntimeSelection = {
    ...(config.mock?.hermesRuntimeSelection ?? automaticHermesSelection),
  };
  resetMockRelayMembers(config);
  resetMockRelayAgents(config);
  resetMockResidentDocuments(config);
  resetMockManagedAgents(config);
  resetMockExchanges(config);
  resetMockRuntimeWork(config);
  resetMockLucaMcpRegistry();
  resetMockPersonas(config);
  resetMockTeams(config);
  seedMockSearchProfiles(config);
  resetMockWorkflows();
  resetMockMesh();
  resetMockUserStatuses();
  resetMockSaveSubscriptions(config);
  resetMockResidentCapabilitySettings(config);
  resetMockPendingCommunityDeepLinks(config);
  mockWebsocketSendMutexWedged = false;
  mockPreviewSessionStatus = "ready";
  popoutWindowRequests.length = 0;
  mockWindows(mockCurrentWindowLabel());
  window.__BUZZ_E2E_COMMANDS__ = [];
  window.__BUZZ_E2E_COMMAND_PAYLOADS__ = [];
  window.__BUZZ_E2E_COMMAND_LOG__ = [];
  window.__BUZZ_E2E_UI_LOG__ = [];
  window.__BUZZ_E2E_SIGNED_EVENTS__ = [];
  window.__BUZZ_E2E_WEBVIEW_ZOOM__ = 1;
  window.__BUZZ_E2E_SET_ARTIFACT_PREVIEW_STATUS__ = (status) => {
    mockPreviewSessionStatus = status;
  };
  window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__ = ({
    channelName,
    channelId,
    content,
    parentEventId,
    pubkey,
    kind,
    mentionPubkeys,
    extraTags,
    createdAt,
    id,
  }) => {
    const channel = mockChannels.find((candidate) =>
      channelId ? candidate.id === channelId : candidate.name === channelName,
    );
    if (!channel) {
      throw new Error(
        `Mock channel ${channelId ?? channelName ?? "(unspecified)"} not found.`,
      );
    }

    return emitMockChannelMessage(
      channel.id,
      content,
      parentEventId,
      pubkey,
      kind,
      mentionPubkeys,
      extraTags,
      createdAt,
      id,
    );
  };
  window.__BUZZ_E2E_EMIT_MOCK_EXCHANGE__ = (seed) => {
    const exchange = mockExchangeFromSeed(seed, config);
    mockExchanges.push(exchange);
    emitMockGlobalEvent(mockExchangeHeadEvent(exchange));
    return exchange.record.exchange_id;
  };
  window.__BUZZ_E2E_PREPEND_MOCK_HISTORY__ = prependMockHistory;
  window.__BUZZ_E2E_EMIT_MOCK_TYPING__ = ({ channelName, pubkey }) => {
    const channel = mockChannels.find(
      (candidate) => candidate.name === channelName,
    );
    if (!channel) {
      throw new Error(`Mock channel ${channelName} not found.`);
    }

    return emitMockTypingIndicator(channel.id, pubkey ?? CHARLIE_PUBKEY);
  };
  window.__BUZZ_E2E_EMIT_TAURI_EVENT__ = (event, payload) => {
    void (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (command: string, payload: unknown) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__.invoke("plugin:event|emit", { event, payload });
  };
  window.__BUZZ_E2E_PROJECT_ANSWERS__ = [];
  window.__BUZZ_E2E_PUSH_PROJECT_PROPOSAL__ = (seed) => {
    mockProjectProposals = [
      ...mockProjectProposals.filter(
        (candidate) => candidate.requestId !== seed.requestId,
      ),
      seed,
    ];
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
      "luca://project-proposal",
      mockProjectProposal(
        seed,
        getActiveIdentity(getConfig())?.pubkey ??
          getMockMemberPubkey(getConfig()),
      ),
    );
  };
  window.__BUZZ_E2E_PUSH_MANAGED_INPUT__ = (seed) => {
    mockManagedInputs = [
      ...mockManagedInputs.filter(
        (candidate) => candidate.pendingId !== seed.pendingId,
      ),
      seed,
    ];
    // The host's pending event carries no question words the list lacks.
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-input-pending", {
      pendingId: seed.pendingId,
    });
  };
  window.__BUZZ_E2E_WITHDRAW_MANAGED_INPUT__ = (pendingId) => {
    mockManagedInputs = mockManagedInputs.filter(
      (candidate) => candidate.pendingId !== pendingId,
    );
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-input-resolved", {
      action: "cancelled",
      pendingId,
    });
  };
  window.__BUZZ_E2E_SETTLE_RESIDENT_WAKE__ = ({ pubkey, error }) => {
    const resident = mockManagedAgents.find(
      (agent) => agent.pubkey.toLowerCase() === pubkey.toLowerCase(),
    );
    if (!resident) {
      throw new Error(`Mock resident ${pubkey} not found.`);
    }
    resident.waking = false;
    if (error) {
      resident.last_error = error;
    } else {
      resident.status = "running";
      resident.pid = 42000 + mockManagedAgents.length;
      resident.last_started_at = new Date().toISOString();
      setMockPresenceStatus(resident.pubkey, "online");
    }
    emitMockAgentsDataChanged();
  };
  window.__BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__ = ({ channelName, kind }) => {
    const channel = mockChannels.find(
      (candidate) => candidate.name === channelName,
    );
    if (!channel) {
      throw new Error(`Mock channel ${channelName} not found.`);
    }

    return hasMockLiveSubscription(channel.id, kind);
  };
  window.__BUZZ_E2E_HAS_MOCK_OWNER_KIND_SUBSCRIPTION__ = ({
    ownerPubkey,
    kind,
  }) => hasMockOwnerKindSubscription(ownerPubkey, kind);
  window.__BUZZ_E2E_PUSH_MOCK_FEED_ITEM__ = (item) => {
    const category = item.category === "mention" ? "mentions" : item.category;
    mockFeedOverrides[category].unshift(item);
    window.dispatchEvent(new CustomEvent("buzz:e2e-home-feed-updated"));
    return item;
  };
  window.__BUZZ_E2E_REPLACE_MOCK_FEED_ITEM__ = (oldId, item) => {
    const category = item.category === "mention" ? "mentions" : item.category;
    // Remove the old item from every category bucket (it may have been in a
    // different bucket or the same one).
    for (const bucket of Object.values(mockFeedOverrides)) {
      const idx = (bucket as RawFeedItem[]).findIndex((r) => r.id === oldId);
      if (idx !== -1) {
        (bucket as RawFeedItem[]).splice(idx, 1);
        break;
      }
    }
    // Insert the replacement at the front of the correct bucket.
    mockFeedOverrides[category].unshift(item);
    window.dispatchEvent(new CustomEvent("buzz:e2e-home-feed-updated"));
    return item;
  };
  window.__BUZZ_E2E_MD_PARSE_COUNT__ = getMarkdownParseCount;
  window.__BUZZ_E2E_ACTIVATE_TIMEOUT__ = (expiresAtMs: number) => {
    const expiresAtSec = expiresAtMs > 0 ? Math.floor(expiresAtMs / 1000) : 0;
    const msg =
      expiresAtSec > 0
        ? `restricted: you are timed out until ${expiresAtSec}`
        : "restricted: you are timed out until 0";
    recordTimeoutFromRejection(msg);
  };
  window.__BUZZ_E2E_INVALIDATE_CHANNELS__ = async () => {
    await window.__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries({
      queryKey: ["channels"],
    });
  };
  window.__BUZZ_E2E_MUTATE_CHANNEL__ = ({
    channelId,
    channelType,
    removeMemberPubkey,
  }) => {
    const channel = mockChannels.find((ch) => ch.id === channelId);
    if (!channel) return;
    if (channelType !== undefined) {
      channel.channel_type = channelType;
    }
    if (removeMemberPubkey !== undefined) {
      channel.members = channel.members.filter(
        (m) => m.pubkey !== removeMemberPubkey,
      );
      syncMockChannel(channel);
    }
    touchMockChannel(channel);
  };
  // get_event defer/release seam — reset counter and queue on each install.
  window.__BUZZ_E2E_GET_EVENT_CALL_COUNT__ = 0;
  window.__BUZZ_E2E_DEFER_GET_EVENT__ = null;
  deferredGetEventQueue = [];
  holdInitialChannelWindow = config.mock?.holdInitialChannelWindow ?? false;
  deferredInitialChannelWindows = [];
  window.__BUZZ_E2E_INITIAL_CHANNEL_WINDOWS_PENDING__ = [];
  window.__BUZZ_E2E_RELEASE_INITIAL_CHANNEL_WINDOWS__ = () => {
    holdInitialChannelWindow = false;
    const queued = deferredInitialChannelWindows.splice(0);
    window.__BUZZ_E2E_INITIAL_CHANNEL_WINDOWS_PENDING__ = [];
    for (const resolve of queued) resolve();
    return queued.length;
  };
  window.__BUZZ_E2E_RELEASE_GET_EVENT__ = () => {
    const queued = deferredGetEventQueue.splice(0);
    for (const entry of queued) {
      entry.run().then(entry.resolve, entry.reject);
    }
    // Disable deferral and reset counter after release so the seam is inert
    // for the remainder of the test (no stray defers from context loads).
    window.__BUZZ_E2E_DEFER_GET_EVENT__ = null;
    window.__BUZZ_E2E_GET_EVENT_CALL_COUNT__ = 0;
    return queued.length;
  };
  window.__BUZZ_E2E_EMIT_MOCK_READ_STATE__ = ({
    clientId,
    contexts,
    createdAt,
    slotId,
  }) => {
    const blob = JSON.stringify({
      v: 1,
      client_id: clientId,
      contexts,
    });
    const event = createMockEvent(
      30078,
      blob,
      [
        ["d", `read-state:${slotId}`],
        ["t", "read-state"],
      ],
      getMockMemberPubkey(config),
      createdAt,
    );
    emitMockLiveEvent(GLOBAL_MOCK_SUBSCRIPTION, event);
    return event;
  };
  window.__BUZZ_E2E_SET_RELAY_CONNECTION_STATE__ = (state) => {
    // Directly emit a connection state change on the relay client singleton,
    // for tests that need to drive degraded relay UI without waiting for the
    // real auth-timeout + reconnect-debounce cycle (~10 s). Reaches the
    // TS-private emitter via a cast so the production class carries no
    // test-only seam.
    (
      relayClient as unknown as {
        connectionStateEmitter: { set: (s: ConnectionState) => void };
      }
    ).connectionStateEmitter.set(state);
  };
  window.__BUZZ_E2E_GET_RELAY_CONNECTION_STATE__ = () =>
    relayClient.getConnectionState();

  window.__BUZZ_E2E_SEED_MOCK_REMINDERS__ = (reminders) => {
    mockReminderEvents.length = 0;
    for (const r of reminders) {
      mockReminderEvents.push(r);
    }
  };

  window.__BUZZ_E2E_SET_STALL_WEBSOCKET_SENDS__ = (stall) => {
    const config = getConfig();
    if (!config?.mock) return;
    config.mock.stallWebsocketSends = stall;
    if (!stall) mockWebsocketSendMutexWedged = false;
  };
  window.__BUZZ_E2E_OPENED_RUNTIME_TASKS__ = [];
  window.__BUZZ_E2E_UPDATE_RUNTIME_TASK__ = (taskId, patch) => {
    const seed = mockRuntimeTasks.find((task) => task.taskId === taskId);
    if (!seed) throw new Error(`No mock runtime task ${taskId}.`);
    Object.assign(seed, patch, {
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    });
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
      "luca://runtime-task",
      mockRuntimeTaskProjection(seed),
    );
  };
  window.__BUZZ_E2E_SET_MODEL_REACHABILITY__ = (mode, options) => {
    const answer = { mode, named: options?.named ?? true };
    if (options?.residentPubkey) {
      mockModelReachabilityByResident.set(
        options.residentPubkey.toLowerCase(),
        answer,
      );
    } else {
      mockModelReachability = answer;
      mockModelReachabilityByResident.clear();
    }
  };
  window.__BUZZ_E2E_SET_OPERATIONAL_STATUSES__ = (statuses) => {
    const activeConfig = getConfig();
    if (activeConfig?.mock)
      activeConfig.mock.managedOperationalStatuses = statuses;
  };
  window.__BUZZ_E2E_SET_MANAGED_PERMISSIONS__ = (permissions) => {
    const activeConfig = getConfig();
    if (activeConfig?.mock) activeConfig.mock.managedPermissions = permissions;
  };
  window.__BUZZ_E2E_SET_UPLOAD_ERROR__ = (message) => {
    const activeConfig = getConfig();
    if (activeConfig?.mock)
      activeConfig.mock.uploadError = message ?? undefined;
  };
  window.__BUZZ_E2E_DISCONNECT_MOCK_WEBSOCKETS__ = () => {
    const socketIds = [...mockSockets.keys()];
    for (const socketId of socketIds) disconnectMockSocket(socketId);
    return socketIds.length;
  };
  // Tests vary mesh admission and models to exercise provider discovery and
  // the managed-agent start preflight.
  window.__BUZZ_E2E_SET_MESH__ = (mesh) => {
    if (mesh.admitted !== undefined) mockMeshState.admitted = mesh.admitted;
    if (mesh.models !== undefined) mockMeshState.models = mesh.models;
    if (mesh.denyReason !== undefined)
      mockMeshState.denyReason = mesh.denyReason;
  };
  let seedTurnSeq = Date.now();
  window.__BUZZ_E2E_SEED_ACTIVE_TURNS__ = ({
    agentPubkey,
    channelId,
    turnId,
    kind = "turn_started",
    payload = null,
  }) => {
    seedTurnSeq += 1;
    const event = {
      seq: seedTurnSeq,
      timestamp: new Date().toISOString(),
      kind,
      agentIndex: 0,
      channelId,
      sessionId: null,
      turnId,
      payload,
    };
    syncAgentTurnsFromEvents(agentPubkey, [event]);
    syncAgentObserverEvents(agentPubkey, [event]);
  };
  window.__BUZZ_E2E_SEED_OBSERVER_EVENTS__ = ({ agentPubkey, events }) => {
    injectObserverEventsForE2E(agentPubkey, events);
  };
  const meshNodeStatus = (
    state: "off" | "running",
    mode: "serve" | "client" | null,
  ) => ({
    state,
    mode,
    health: { status: "ok" as const, reason: null },
    apiBaseUrl: state === "running" ? "http://127.0.0.1:9337/v1" : null,
    consoleUrl: null,
    modelId: mockMeshState.models[0]?.id ?? null,
    modelName: mockMeshState.models[0]?.name ?? null,
    inviteToken: state === "running" ? "mock-endpoint-addr" : null,
    endpointId: state === "running" ? "mock-endpoint-id" : null,
    deviceId: state === "running" ? "mock-endpoint-id" : null,
    deviceName: state === "running" ? "Mock desktop" : null,
  });
  const notebookFixtureItems = [
    {
      itemId: "note-launch-language",
      lineageRootId: "note-launch-language-root",
      kind: "memory_note",
      status: "active",
      authorship: "resident",
      revision: 2,
      pinnedOwnerCorrection: false,
      title: null,
      body: "The launch language should make persistent identity concrete before explaining the wider continuity system.",
      category: "decision",
      sourceEventIds: ["mock-general-alice"],
      sourcePageIds: [],
      createdAt: "2026-08-04T15:30:00Z",
      updatedAt: "2026-08-06T19:12:00Z",
    },
    {
      itemId: "note-open-thread",
      lineageRootId: "note-open-thread-root",
      kind: "memory_note",
      status: "active",
      authorship: "owner",
      revision: 3,
      pinnedOwnerCorrection: true,
      title: null,
      body: "Return to the beta invitation after the installed-app continuity proof is captured.",
      category: "open_question",
      sourceEventIds: ["mock-general-welcome"],
      sourcePageIds: [],
      createdAt: "2026-08-05T12:00:00Z",
      updatedAt: "2026-08-06T20:02:00Z",
    },
    {
      itemId: "page-field-notes",
      lineageRootId: "page-field-notes-root",
      kind: "journal_page",
      status: "active",
      authorship: "resident",
      revision: 1,
      pinnedOwnerCorrection: false,
      title: "What should remain when the session closes",
      body: "## Working note\n\nContinuity should feel less like retrieval and more like returning to a desk where the unfinished work is still arranged.\n\n- preserve the unresolved question\n- keep authorship visible\n- let the owner correct without impersonating",
      category: null,
      sourceEventIds: ["mock-general-alice"],
      sourcePageIds: [],
      createdAt: "2026-08-06T18:15:00Z",
      updatedAt: "2026-08-06T18:15:00Z",
    },
  ];
  const notebookDetail = (itemId: string) => {
    const item =
      notebookFixtureItems.find((candidate) => candidate.itemId === itemId) ??
      notebookFixtureItems[0];
    return {
      availability: "ready",
      item,
      revisions: [item],
      annotations:
        item.kind === "journal_page"
          ? [
              {
                ...item,
                itemId: "annotation-field-notes",
                lineageRootId: "annotation-field-notes-root",
                kind: "journal_annotation",
                authorship: "owner",
                title: null,
                body: "Keep this framing for the public identity explainer.",
                sourceEventIds: [],
                sourcePageIds: [item.itemId],
                createdAt: "2026-08-06T18:40:00Z",
                updatedAt: "2026-08-06T18:40:00Z",
              },
            ]
          : [],
    };
  };
  const primaryBrainResident = mockManagedAgents[0] ?? {
    pubkey: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    name: "Mara",
  };
  const secondaryBrainResident = mockManagedAgents[1] ?? primaryBrainResident;
  const brainSource = {
    sourceId: "source-fixture",
    sourceKind: "text_folder",
    displayName: "Launch Notes",
    status: "ready",
    fileCount: 4,
    chunkCount: 8,
    changedFileCount: 1,
    indexedAt: "2026-08-08T20:02:00Z",
  };
  const brainPreview = {
    previewId: "preview-fixture",
    previewToken: "preview-token-fixture",
    sourceKind: "text_folder",
    displayName: "Launch Notes",
    acceptedBytes: 6_144,
    writeCount: 0,
    expiresAt: "2026-08-08T20:15:00Z",
    canCommit: true,
    rows: [
      {
        relativePath: "planning/launch.md",
        status: "changed",
        byteCount: 2_048,
        reasonCode: null,
      },
      {
        relativePath: "planning/identity.md",
        status: "duplicate",
        byteCount: 4_096,
        reasonCode: "content-unchanged",
      },
      {
        relativePath: "private/.env",
        status: "credential_like",
        byteCount: 92,
        reasonCode: "credential-pattern",
      },
      {
        relativePath: "archive/brief.pdf",
        status: "unsupported",
        byteCount: 41_200,
        reasonCode: "unsupported-extension",
      },
    ],
  };
  let brainGrants = [
    {
      grantId: "grant-active",
      sourceId: brainSource.sourceId,
      residentPubkey: primaryBrainResident.pubkey,
      residentName: primaryBrainResident.name,
      state: "active",
      providerEgress: "local",
      canReconfirm: false,
    },
    {
      grantId: "grant-stale",
      sourceId: brainSource.sourceId,
      residentPubkey: secondaryBrainResident.pubkey,
      residentName: secondaryBrainResident.name,
      state: "stale",
      providerEgress: "remote",
      canReconfirm: true,
    },
  ];
  const brainReceipts = [
    {
      receiptId: "receipt-fixture",
      sourceId: brainSource.sourceId,
      residentPubkey: primaryBrainResident.pubkey,
      status: "ready",
      selectedChunkCount: 2,
      truncated: false,
      createdAt: "2026-08-08T20:03:00Z",
    },
  ];
  const brainState = (availability: string) => ({
    availability,
    sources: availability === "ready" ? [brainSource] : [],
    grants: availability === "ready" ? brainGrants : [],
    receipts: availability === "ready" ? brainReceipts : [],
  });
  const brainFixtures = () => ({
    preview: brainPreview,
    imports: [
      {
        importTransactionId: "import-running",
        state: "running",
        completedItems: 1,
        totalItems: 4,
        errorCode: null,
        canCancel: true,
        canRetry: false,
      },
      {
        importTransactionId: "import-cancelled",
        state: "cancelled",
        completedItems: 0,
        totalItems: 4,
        errorCode: "owner-cancelled",
        canCancel: false,
        canRetry: true,
      },
      {
        importTransactionId: "import-failed",
        state: "failed",
        completedItems: 0,
        totalItems: 4,
        errorCode: "snapshot-changed",
        canCancel: false,
        canRetry: true,
      },
    ],
    ready: brainState("ready"),
    empty: brainState("empty"),
    locked: brainState("locked"),
    unavailable: brainState("unavailable"),
  });
  const connectedDiscoveries = [
    {
      discoveryId: "discovery-repository-luca",
      sourceKind: "repository",
      displayName: "luca-agent-network",
      itemCount: 842,
      earliestAt: null,
      latestAt: "2026-08-09T03:12:00Z",
    },
    {
      discoveryId: "discovery-repository-atlas",
      sourceKind: "repository",
      displayName: "atlas-notes",
      itemCount: 34,
      earliestAt: null,
      latestAt: "2026-08-08T20:10:00Z",
    },
    {
      discoveryId: "discovery-repository-field-kit",
      sourceKind: "repository",
      displayName: "field-kit",
      itemCount: 57,
      earliestAt: null,
      latestAt: "2026-08-08T21:15:00Z",
    },
    {
      discoveryId: "discovery-codex",
      sourceKind: "codex_history",
      displayName: "Codex",
      itemCount: 128,
      earliestAt: "2026-05-02T10:00:00Z",
      latestAt: "2026-08-09T03:18:00Z",
    },
    {
      discoveryId: "discovery-claude",
      sourceKind: "claude_history",
      displayName: "Claude Code",
      itemCount: 94,
      earliestAt: "2026-04-14T08:00:00Z",
      latestAt: "2026-08-08T22:40:00Z",
    },
  ];
  let connectedSources = [
    {
      sourceId: "connected-repository-luca",
      sourceKind: "repository",
      displayName: "luca-agent-network",
      status: "current",
      itemCount: 842,
      entryCount: 2_418,
      lastRefreshedAt: "2026-08-09T03:12:00Z",
    },
  ];
  let connectedRecallGrants = [
    {
      grantId: "connected-recall-luca",
      sourceId: "connected-repository-luca",
      residentPubkey: primaryBrainResident.pubkey,
      state: "active",
      canReconfirm: false,
    },
    {
      grantId: "connected-recall-mara",
      sourceId: "connected-repository-luca",
      residentPubkey: secondaryBrainResident.pubkey,
      state: "stale",
      canReconfirm: true,
    },
  ];
  let connectedRepositoryGrants = connectedRecallGrants.map((grant) => ({
    grantId: `work-${grant.grantId}`,
    sourceId: grant.sourceId,
    residentPubkey: grant.residentPubkey,
    state: grant.state,
  }));
  const connectedRepositoryReceipts = [
    {
      receiptId: "repository-receipt-fixture",
      sourceId: "connected-repository-luca",
      residentPubkey: primaryBrainResident.pubkey,
      operation: "repo_read",
      status: "completed",
      changedPathCount: 0,
      createdAt: "2026-08-09T03:14:00Z",
    },
  ];
  let connectedModeInitialized = false;
  const connectedBrainFixtureMode = () => {
    const query = window.location.hash.split("?", 2)[1] ?? "";
    return new URLSearchParams(query).get("brainConnections") ?? "ready";
  };
  const initializeConnectedMode = () => {
    if (connectedModeInitialized) return;
    connectedModeInitialized = true;
    if (connectedBrainFixtureMode() === "empty") {
      connectedSources = [];
      connectedRecallGrants = [];
      connectedRepositoryGrants = [];
    } else if (connectedBrainFixtureMode() === "attention") {
      connectedSources = connectedSources.map((source) => ({
        ...source,
        status: "needs_attention",
      }));
    }
    if (getConfig()?.mock?.conversationContextFixture === "multiple") {
      connectedSources = [
        ...connectedSources,
        {
          sourceId: "connected-codex-history",
          sourceKind: "codex_history",
          displayName: "Codex history",
          status: "current",
          itemCount: 128,
          entryCount: 256,
          lastRefreshedAt: "2026-08-09T03:18:00Z",
        },
        {
          sourceId: "connected-claude-history",
          sourceKind: "claude_history",
          displayName: "Claude Code history",
          status: "current",
          itemCount: 94,
          entryCount: 188,
          lastRefreshedAt: "2026-08-08T22:40:00Z",
        },
      ];
    }
  };
  const connectedBrainInventory = () => {
    initializeConnectedMode();
    return {
      consentCopy:
        "Luca keeps a private local index while your originals stay where they are. Your agents may send only relevant excerpts to their configured models. Repository edits and commands always ask first.",
      discoveries: connectedDiscoveries,
      sources: connectedSources,
      recallGrants: connectedRecallGrants,
      repositoryGrants: connectedRepositoryGrants,
      repositoryReceipts: connectedRepositoryReceipts.filter((receipt) =>
        connectedSources.some((source) => source.sourceId === receipt.sourceId),
      ),
    };
  };
  type MockConversationContextRecord = {
    projectId: string | null;
    primaryMode: "inherit" | "none" | "source";
    primarySourceId: string | null;
    additionalSourceIds: string[];
    revision: number;
  };
  type MockProjectContextRecord = {
    primarySourceId: string | null;
    additionalSourceIds: string[];
    revision: number;
  };
  let conversationContextRevision = 1;
  const mockConversationContexts = new Map<
    string,
    MockConversationContextRecord
  >();
  const mockProjectContexts = new Map<string, MockProjectContextRecord>();
  const nextConversationContextRevision = () => {
    const revision = conversationContextRevision;
    conversationContextRevision += 1;
    return revision;
  };
  const validContextSourceIds = (sourceIds: readonly string[]) => [
    ...new Set(
      sourceIds.filter((sourceId) =>
        connectedSources.some((source) => source.sourceId === sourceId),
      ),
    ),
  ];
  const mockConversationContextView = (conversationId: string) => {
    const room = mockConversationContexts.get(conversationId);
    if (!room) throw new Error("conversation context has not been initialized");
    const project = room.projectId
      ? mockProjectContexts.get(room.projectId)
      : undefined;
    const primarySourceId =
      room.primaryMode === "source"
        ? room.primarySourceId
        : room.primaryMode === "none"
          ? null
          : (project?.primarySourceId ?? null);
    const primaryOrigin = room.primaryMode === "inherit" ? "project" : "room";
    const additional: Array<{ sourceId: string; origin: "project" | "room" }> =
      [];
    const seen = new Set<string>();
    for (const sourceId of project?.additionalSourceIds ?? []) {
      if (sourceId !== primarySourceId && !seen.has(sourceId)) {
        seen.add(sourceId);
        additional.push({ sourceId, origin: "project" });
      }
    }
    for (const sourceId of room.additionalSourceIds) {
      if (sourceId !== primarySourceId && !seen.has(sourceId)) {
        seen.add(sourceId);
        additional.push({ sourceId, origin: "room" });
      }
    }
    const projectSource = (sourceId: string, role: string, origin: string) => {
      const source = connectedSources.find(
        (candidate) => candidate.sourceId === sourceId,
      );
      if (!source) return null;
      const missing =
        role === "working_folder" &&
        getConfig()?.mock?.conversationContextFixture === "missing";
      return {
        sourceId,
        label: source.displayName,
        role,
        origin,
        sourceKind: source.sourceKind,
        availability: missing
          ? "missing"
          : source.status === "current"
            ? "available"
            : "needs_attention",
        nativeDirectory: source.sourceKind === "repository",
      };
    };
    const primary = primarySourceId
      ? projectSource(primarySourceId, "working_folder", primaryOrigin)
      : null;
    const additionalSources = additional
      .map(({ sourceId, origin }) =>
        projectSource(sourceId, "additional_source", origin),
      )
      .filter((source) => source !== null);
    const status =
      primary?.availability === "missing"
        ? "missing_primary"
        : [primary, ...additionalSources].some(
              (source) => source && source.availability !== "available",
            )
          ? "degraded"
          : primary || additionalSources.length > 0
            ? "ready"
            : "empty";
    return {
      conversationId,
      projectId: room.projectId,
      primary,
      additionalSources,
      status,
      revision: Math.max(room.revision, project?.revision ?? 0),
      capabilities: [
        {
          label: "Working folder access",
          state:
            primary?.availability === "available"
              ? "available"
              : primary
                ? "needs_attention"
                : "runtime_managed",
          detail:
            primary?.availability === "available"
              ? "Used as the native working directory on the next turn"
              : primary
                ? "Relink this folder before native tools can use it"
                : "No primary folder is selected for this room",
        },
        {
          label: "Additional folder access",
          state: "runtime_managed",
          detail:
            "Negotiated with the resident's selected runtime; Brain access remains available",
        },
        {
          label: "MCPs, skills, and plugins",
          state: "runtime_managed",
          detail: "Uses the runtime's existing configuration",
        },
      ],
    };
  };
  const brainFixtureMode = () => {
    const query = window.location.hash.split("?", 2)[1] ?? "";
    return new URLSearchParams(query).get("brainFixture") ?? "ready";
  };
  const mutateBrainGrant = (
    command: string,
    payload: { input?: { sourceId?: string; residentPubkey?: string } },
  ) => {
    const sourceId = payload.input?.sourceId ?? brainSource.sourceId;
    const residentPubkey =
      payload.input?.residentPubkey ?? primaryBrainResident.pubkey;
    const resident = mockManagedAgents.find(
      (candidate) => candidate.pubkey === residentPubkey,
    );
    const nextState = command.startsWith("revoke") ? "revoked" : "active";
    const current = brainGrants.find(
      (grant) =>
        grant.sourceId === sourceId && grant.residentPubkey === residentPubkey,
    );
    const grant = {
      grantId: current?.grantId ?? `grant-${residentPubkey.slice(0, 8)}`,
      sourceId,
      residentPubkey,
      residentName: resident?.name ?? residentPubkey,
      state: nextState,
      providerEgress: current?.providerEgress ?? "remote",
      canReconfirm: false,
    };
    brainGrants = [
      ...brainGrants.filter(
        (candidate) =>
          candidate.sourceId !== sourceId ||
          candidate.residentPubkey !== residentPubkey,
      ),
      grant,
    ];
    return { grant, replayed: current?.state === nextState };
  };
  if (
    new URLSearchParams(window.location.search).get("harness-fixture") === "1"
  ) {
    window.__BUZZ_E2E_HARNESS_DASHBOARD__ ??= createHarnessDashboardFixture();
  }
  const handleMockCommand = async (command: string, payload: unknown) => {
    const activeConfig = getConfig();
    const identity = getActiveIdentity(activeConfig);
    window.__BUZZ_E2E_COMMANDS__?.push(command);
    const loggedPayload = (() => {
      try {
        return JSON.parse(JSON.stringify(payload ?? null));
      } catch {
        return null;
      }
    })();
    window.__BUZZ_E2E_COMMAND_PAYLOADS__?.push({
      command,
      payload: loggedPayload,
    });
    window.__BUZZ_E2E_COMMAND_LOG__?.push({ command, payload });

    const harness = harnessDashboardFixtureCommand(command, payload);
    if (harness.handled) return harness.value;

    switch (command) {
      case "list_harness_sessions":
        return {
          sourceId: null,
          runtimeFamily: (payload as { runtimeFamily: string }).runtimeFamily,
          sessions: [],
          truncated: false,
          notice: "Browser preview has no access to native sessions.",
        };
      case "query_agent_inbox":
      case "read_agent_inbox_task":
      case "mark_agent_inbox_task_read":
      case "get_agent_inbox_read_positions":
      case "send_agent_inbox_reply":
      case "send_agent_inbox_message":
        return agentInboxFixtureCommand(command, payload);
      // ── The app log ────────────────────────────────────────────────────
      // Additive: the webview's error tee has to reach *something* under the
      // mock bridge, and a spec has to be able to see that it did.
      case "append_ui_log": {
        const line = (payload ?? {}) as {
          level?: string;
          source?: string;
          message?: string;
        };
        window.__BUZZ_E2E_UI_LOG__?.push({
          level: String(line.level ?? ""),
          source: String(line.source ?? ""),
          message: String(line.message ?? ""),
        });
        return null;
      }
      case "app_log_path":
        return "/Users/mock/Library/Application Support/luca/logs/polyphonic.log";
      case "read_recent_app_log": {
        const redactPaths =
          (payload as { redactPaths?: boolean } | null)?.redactPaths === true;
        const path = redactPaths
          ? "[REDACTED:absolute_path]"
          : "/Users/mock/Library/Application Support/luca";
        return [
          `2026-09-15T08:12:03.123Z info buzz_lib::diag polyphonic starting: version=0.0.0-mock build=debug os=macos/aarch64 data_dir=${path}`,
          "2026-09-15T08:12:03.456Z info buzz_lib::relay [relay] phase=boot effective_relay_url=ws://localhost:3000 mode=mock setup_default=ws://localhost:3000",
        ].join("\n");
      }
      case "list_artifacts": {
        const filter =
          (
            (payload ?? {}) as {
              input?: {
                query?: string;
                kinds?: string[];
                deleted?: "active" | "deleted" | "all";
                cursor?: string;
                limit?: number;
              };
            }
          ).input ?? {};
        const query = filter.query?.trim().toLowerCase() ?? "";
        const artifacts = mockArtifacts.filter((artifact) => {
          if (filter.deleted === "deleted" && !artifact.deleted_at)
            return false;
          if (
            (!filter.deleted || filter.deleted === "active") &&
            artifact.deleted_at
          )
            return false;
          if (filter.kinds?.length && !filter.kinds.includes(artifact.kind))
            return false;
          return (
            !query ||
            [
              artifact.title,
              artifact.id,
              String(artifact.provenance.resident_pubkey ?? ""),
              String(artifact.provenance.conversation_id ?? ""),
            ]
              .join(" ")
              .toLowerCase()
              .includes(query)
          );
        });
        artifacts.sort(
          (left, right) =>
            Number(right.pinned) - Number(left.pinned) ||
            right.updated_at.localeCompare(left.updated_at) ||
            right.id.localeCompare(left.id),
        );
        const offset = Number.parseInt(filter.cursor ?? "0", 10);
        const limit = Math.min(filter.limit ?? 100, 500);
        const page = artifacts.slice(offset, offset + limit);
        return {
          artifacts: page.map(mockArtifactView),
          nextCursor:
            offset + page.length < artifacts.length
              ? String(offset + page.length)
              : null,
          total: artifacts.length,
        };
      }
      case "get_artifact": {
        const artifactId = (
          payload as { input?: { artifactId?: string } } | null
        )?.input?.artifactId;
        const artifact = mockArtifacts.find((item) => item.id === artifactId);
        if (!artifact) throw new Error("artifact unavailable");
        return mockArtifactView(artifact);
      }
      case "list_artifact_versions": {
        const artifactId = (
          payload as { input?: { artifactId?: string } } | null
        )?.input?.artifactId;
        const artifact = mockArtifacts.find((item) => item.id === artifactId);
        return (
          artifact?.versions.map((version) =>
            mockArtifactVersionView(artifact, version),
          ) ?? []
        );
      }
      case "read_artifact_preview": {
        const input =
          (
            (payload ?? {}) as {
              input?: { artifactId?: string; version?: number | null };
            }
          ).input ?? {};
        const artifact = mockArtifacts.find(
          (item) => item.id === input.artifactId,
        );
        if (!artifact) throw new Error("artifact unavailable");
        const capability = String(artifact.preview.capability ?? "generic");
        const previewType =
          capability === "app"
            ? "app"
            : capability === "image"
              ? "binary"
              : capability === "generic"
                ? "unsupported"
                : "text";
        const number = input.version ?? artifact.current_version;
        const version = mockArtifactVersionView(
          artifact,
          artifact.versions.find(
            (candidate) => Number(candidate.number) === number,
          ) ?? { number },
        );
        return {
          previewType,
          artifact: mockArtifactView(artifact),
          version,
          contentUtf8: artifact.preview.text ?? null,
          contentBase64: artifact.preview.content_base64 ?? null,
          truncated: false,
          ...(previewType === "unsupported"
            ? { reason: "No safe inline renderer is available." }
            : {}),
        };
      }
      case "get_artifact_preview_state": {
        const artifactId = (
          payload as { input?: { artifactId?: string } } | null
        )?.input?.artifactId;
        const artifact = mockArtifacts.find((item) => item.id === artifactId);
        if (!artifact) throw new Error("artifact-not-found");
        return {
          artifactId: artifact.id,
          activeSession:
            artifact.kind === "app" && mockPreviewSessionStatus !== "stopped"
              ? mockPreviewSession()
              : null,
          lastPreview: mockArtifactView(artifact).lastPreview,
        };
      }
      case "prepare_artifact_preview": {
        const input = (
          payload as {
            input?: { artifactId?: string; version?: number | null };
          } | null
        )?.input;
        const artifact = mockArtifacts.find(
          (item) => item.id === input?.artifactId,
        );
        if (!artifact) throw new Error("artifact-not-found");
        const version = input?.version ?? artifact.current_version;
        return {
          artifactId: artifact.id,
          version,
          presentationId: `presentation-${artifact.id}-${version}`,
          renderer: "sandboxed_html",
          // Browser-only stand-in for the native luca-artifact:// URI. It lets
          // Chromium render the exact bytes while the packaged WebKit smoke
          // remains responsible for proving the real native scheme + CSP.
          uri: `data:text/html;charset=utf-8,${encodeURIComponent(String(artifact.preview.text ?? ""))}`,
          mediaType: artifact.media_type,
          expiresAt: "2026-08-22T03:14:00Z",
        };
      }
      case "revoke_artifact_preview":
        return true;
      case "list_artifact_receipts": {
        const conversationId = (
          payload as { input?: { conversationId?: string } } | null
        )?.input?.conversationId;
        if (conversationId !== "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50") {
          return [];
        }
        return [
          {
            id: "receipt-threshold-study",
            artifactId: "threshold-study",
            artifactTitle: "threshold-study.html",
            version: 3,
            state: "linked",
            conversationId,
            residentPubkey: ALICE_PUBKEY,
            turnId: "artifact-turn-3",
            dispatchReceiptId: "dispatch-artifact-turn-3",
            sessionEpoch: 4,
            finalMessageId: "mock-general-alice",
            createdAt: "2026-08-21T03:04:00Z",
          },
        ];
      }
      case "get_preview_session":
      case "refresh_preview_health":
        return mockPreviewSession();
      case "detach_preview_session":
        mockPreviewSessionStatus = "stopped";
        return null;
      case "import_artifact_from_picker":
        return null;
      case "pin_artifact": {
        const input =
          (
            (payload ?? {}) as {
              input?: { artifactId?: string; pinned?: boolean };
            }
          ).input ?? {};
        mockArtifacts = mockArtifacts.map((artifact) =>
          artifact.id === input.artifactId
            ? { ...artifact, pinned: input.pinned ?? false }
            : artifact,
        );
        return mockArtifactView(
          mockArtifacts.find((artifact) => artifact.id === input.artifactId) ??
            mockArtifacts[0],
        );
      }
      case "soft_delete_artifact": {
        const artifactId = (
          payload as { input?: { artifactId?: string } } | null
        )?.input?.artifactId;
        mockArtifacts = mockArtifacts.map((artifact) =>
          artifact.id === artifactId
            ? { ...artifact, deleted_at: new Date().toISOString() }
            : artifact,
        );
        return mockArtifactView(
          mockArtifacts.find((artifact) => artifact.id === artifactId) ??
            mockArtifacts[0],
        );
      }
      case "restore_artifact": {
        const artifactId = (
          payload as { input?: { artifactId?: string } } | null
        )?.input?.artifactId;
        mockArtifacts = mockArtifacts.map((artifact) =>
          artifact.id === artifactId
            ? { ...artifact, deleted_at: null }
            : artifact,
        );
        return mockArtifactView(
          mockArtifacts.find((artifact) => artifact.id === artifactId) ??
            mockArtifacts[0],
        );
      }
      case "revert_artifact": {
        const input =
          ((payload ?? {}) as { input?: { artifactId?: string } }).input ?? {};
        mockArtifacts = mockArtifacts.map((artifact) =>
          artifact.id === input.artifactId
            ? {
                ...artifact,
                current_version: artifact.current_version + 1,
                current_version_id: `${artifact.id}-v${artifact.current_version + 1}`,
              }
            : artifact,
        );
        return {
          artifact: mockArtifactView(
            mockArtifacts.find(
              (artifact) => artifact.id === input.artifactId,
            ) ?? mockArtifacts[0],
          ),
        };
      }
      case "export_artifact":
        return true;
      case "set_artifact_canvas_window_open":
        return {
          mode:
            window.innerWidth >= 1600
              ? "expanded"
              : window.innerWidth >= 1024
                ? "contained"
                : "focus",
          changed: false,
        };
      case "sync_conversation_context": {
        initializeConnectedMode();
        const input = (
          (payload ?? {}) as {
            input?: {
              conversationId?: string;
              projectId?: string | null;
              projectSourceIds?: string[];
            };
          }
        ).input;
        const conversationId = input?.conversationId;
        if (!conversationId) throw new Error("conversation id is required");
        const projectId = input.projectId ?? null;
        if (projectId && !mockProjectContexts.has(projectId)) {
          const valid = validContextSourceIds(input.projectSourceIds ?? []);
          const primarySourceId =
            valid.find(
              (sourceId) =>
                connectedSources.find((source) => source.sourceId === sourceId)
                  ?.sourceKind === "repository",
            ) ?? null;
          mockProjectContexts.set(projectId, {
            primarySourceId,
            additionalSourceIds: valid.filter(
              (sourceId) => sourceId !== primarySourceId,
            ),
            revision: nextConversationContextRevision(),
          });
        }
        const current = mockConversationContexts.get(conversationId);
        if (!current) {
          mockConversationContexts.set(conversationId, {
            projectId,
            primaryMode: "inherit",
            primarySourceId: null,
            additionalSourceIds: [],
            revision: nextConversationContextRevision(),
          });
        } else if (current.projectId !== projectId) {
          current.projectId = projectId;
          current.revision = nextConversationContextRevision();
        }
        return mockConversationContextView(conversationId);
      }
      case "get_conversation_context": {
        const conversationId = (
          (payload ?? {}) as { input?: { conversationId?: string } }
        ).input?.conversationId;
        if (!conversationId) throw new Error("conversation id is required");
        return mockConversationContextView(conversationId);
      }
      case "update_conversation_context": {
        const input = (
          (payload ?? {}) as {
            input?: {
              conversationId?: string;
              projectId?: string | null;
              expectedRevision?: number;
              primaryMode?: "inherit" | "none" | "source";
              primarySourceId?: string | null;
              additionalSourceIds?: string[];
            };
          }
        ).input;
        const conversationId = input?.conversationId;
        if (!conversationId) throw new Error("conversation id is required");
        const current = mockConversationContexts.get(conversationId);
        if (!current) throw new Error("conversation context is unavailable");
        const effective = mockConversationContextView(conversationId);
        if (
          input.expectedRevision !== effective.revision ||
          current.projectId !== (input.projectId ?? null)
        ) {
          throw new Error(
            "conversation context changed; refresh and try again",
          );
        }
        current.projectId = input.projectId ?? null;
        current.primaryMode = input.primaryMode ?? "none";
        current.primarySourceId = input.primarySourceId ?? null;
        current.additionalSourceIds = validContextSourceIds(
          input.additionalSourceIds ?? [],
        );
        current.revision = nextConversationContextRevision();
        return mockConversationContextView(conversationId);
      }
      case "promote_conversation_context_to_project": {
        const input = (
          (payload ?? {}) as {
            input?: {
              conversationId?: string;
              projectId?: string | null;
              expectedRevision?: number;
            };
          }
        ).input;
        const conversationId = input?.conversationId;
        const projectId = input?.projectId;
        if (!conversationId || !projectId) {
          throw new Error("project context is required");
        }
        const view = mockConversationContextView(conversationId);
        if (input.expectedRevision !== view.revision) {
          throw new Error(
            "conversation context changed; refresh and try again",
          );
        }
        mockProjectContexts.set(projectId, {
          primarySourceId: view.primary?.sourceId ?? null,
          additionalSourceIds: view.additionalSources.map(
            (source: { sourceId: string }) => source.sourceId,
          ),
          revision: nextConversationContextRevision(),
        });
        const current = mockConversationContexts.get(conversationId);
        if (!current) throw new Error("conversation context is unavailable");
        current.projectId = projectId;
        current.primaryMode = "inherit";
        current.primarySourceId = null;
        current.additionalSourceIds = [];
        current.revision = nextConversationContextRevision();
        return mockConversationContextView(conversationId);
      }
      case "remove_conversation_context_override": {
        const input = (
          (payload ?? {}) as {
            input?: { conversationId?: string; expectedRevision?: number };
          }
        ).input;
        const conversationId = input?.conversationId;
        if (!conversationId) throw new Error("conversation id is required");
        const current = mockConversationContexts.get(conversationId);
        if (!current) throw new Error("conversation context is unavailable");
        if (
          input.expectedRevision !==
          mockConversationContextView(conversationId).revision
        ) {
          throw new Error(
            "conversation context changed; refresh and try again",
          );
        }
        current.primaryMode = "inherit";
        current.primarySourceId = null;
        current.additionalSourceIds = [];
        current.revision = nextConversationContextRevision();
        return mockConversationContextView(conversationId);
      }
      case "pick_conversation_context_folder": {
        const input = (
          (payload ?? {}) as {
            input?: { conversationId?: string; expectedRevision?: number };
          }
        ).input;
        const conversationId = input?.conversationId;
        if (!conversationId) throw new Error("conversation id is required");
        const current = mockConversationContexts.get(conversationId);
        if (!current) throw new Error("conversation context is unavailable");
        if (
          input.expectedRevision !==
          mockConversationContextView(conversationId).revision
        ) {
          throw new Error(
            "conversation context changed; refresh and try again",
          );
        }
        const repository = connectedSources.find(
          (source) => source.sourceKind === "repository",
        );
        if (!repository) throw new Error("Connect a folder in Brain first.");
        current.primaryMode = "source";
        current.primarySourceId = repository.sourceId;
        current.revision = nextConversationContextRevision();
        return mockConversationContextView(conversationId);
      }
      case "discover_connected_brain_sources":
      case "list_connected_brain_sources":
        return connectedBrainInventory();
      case "add_connected_brain_root":
        return connectedBrainInventory();
      case "connect_connected_brain_source": {
        if (activeConfig?.mock?.connectedBrainConnectDelayMs) {
          await new Promise((resolve) =>
            window.setTimeout(
              resolve,
              activeConfig.mock?.connectedBrainConnectDelayMs,
            ),
          );
        }
        const injectedFailure =
          activeConfig?.mock?.connectedBrainConnectErrors?.shift();
        if (injectedFailure) throw new Error(injectedFailure);
        initializeConnectedMode();
        const input = (payload ?? {}) as {
          input?: { discoveryIds?: string[] };
        };
        const selected = connectedDiscoveries.filter((discovery) =>
          input.input?.discoveryIds?.includes(discovery.discoveryId),
        );
        const created = selected.map((discovery) => ({
          sourceId: `connected-${discovery.discoveryId}`,
          sourceKind: discovery.sourceKind,
          displayName: discovery.displayName,
          status: "current",
          itemCount: discovery.itemCount,
          entryCount: Math.max(discovery.itemCount * 2, 1),
          lastRefreshedAt: "2026-08-09T03:20:00Z",
        }));
        connectedSources = [
          ...connectedSources.filter(
            (source) =>
              !created.some(
                (candidate) => candidate.sourceId === source.sourceId,
              ),
          ),
          ...created,
        ];
        for (const source of created) {
          for (const resident of mockManagedAgents) {
            const grant = {
              grantId: `recall-${source.sourceId}-${resident.pubkey.slice(0, 8)}`,
              sourceId: source.sourceId,
              residentPubkey: resident.pubkey,
              state: "active",
              canReconfirm: false,
            };
            connectedRecallGrants.push(grant);
            if (source.sourceKind === "repository") {
              connectedRepositoryGrants.push({
                grantId: `work-${grant.grantId}`,
                sourceId: source.sourceId,
                residentPubkey: resident.pubkey,
                state: "active",
              });
            }
          }
        }
        return { sources: created, replayed: false };
      }
      case "refresh_connected_brain_source": {
        const sourceId = ((payload ?? {}) as { input?: { sourceId?: string } })
          .input?.sourceId;
        const sources = connectedSources
          .filter((source) => source.sourceId === sourceId)
          .map((source) => ({
            ...source,
            status: "current",
            lastRefreshedAt: "2026-08-09T03:22:00Z",
          }));
        connectedSources = connectedSources.map(
          (source) =>
            sources.find((next) => next.sourceId === source.sourceId) ?? source,
        );
        return { sources, replayed: false };
      }
      case "disconnect_connected_brain_source": {
        const sourceId = ((payload ?? {}) as { input?: { sourceId?: string } })
          .input?.sourceId;
        connectedSources = connectedSources.filter(
          (source) => source.sourceId !== sourceId,
        );
        connectedRecallGrants = connectedRecallGrants.filter(
          (grant) => grant.sourceId !== sourceId,
        );
        connectedRepositoryGrants = connectedRepositoryGrants.filter(
          (grant) => grant.sourceId !== sourceId,
        );
        return connectedBrainInventory();
      }
      case "reconfirm_connected_brain_source":
      case "revoke_connected_brain_resident": {
        const input = (payload ?? {}) as {
          input?: { sourceId?: string; residentPubkey?: string };
        };
        const nextState =
          command === "revoke_connected_brain_resident" ? "revoked" : "active";
        connectedRecallGrants = connectedRecallGrants.map((grant) =>
          grant.sourceId === input.input?.sourceId &&
          grant.residentPubkey === input.input?.residentPubkey
            ? {
                ...grant,
                state: nextState,
                canReconfirm: false,
              }
            : grant,
        );
        connectedRepositoryGrants = connectedRepositoryGrants.map((grant) =>
          grant.sourceId === input.input?.sourceId &&
          grant.residentPubkey === input.input?.residentPubkey
            ? { ...grant, state: nextState }
            : grant,
        );
        return connectedBrainInventory();
      }
      case "get_owner_brain_fixtures":
        return brainFixtures();
      case "get_owner_brain_state": {
        const mode = brainFixtureMode();
        if (["empty", "locked", "unavailable"].includes(mode)) {
          return brainState(mode);
        }
        return brainState("ready");
      }
      case "pick_and_preview_owner_brain_source":
      case "preview_owner_brain_source":
        return brainPreview;
      case "commit_owner_brain_import":
        if (brainFixtureMode() === "failed") {
          throw new Error("owner-brain-stale");
        }
        await new Promise((resolve) => window.setTimeout(resolve, 350));
        return {
          importTransactionId: "import-fixture-commit",
          previewId: brainPreview.previewId,
          sourceId: brainSource.sourceId,
          rootSnapshotHash: "sha256:brain-fixture",
          state: "committed",
          importedFileCount: 2,
          importedChunkCount: 4,
          completedAt: "2026-08-08T20:16:00Z",
          replayed: brainFixtureMode() === "duplicate",
        };
      case "cancel_owner_brain_import":
        return true;
      case "grant_owner_brain_source":
      case "revoke_owner_brain_source":
      case "reconfirm_owner_brain_source":
        return mutateBrainGrant(
          command,
          (payload ?? {}) as {
            input?: { sourceId?: string; residentPubkey?: string };
          },
        );
      case "get_resident_continuity":
      case "set_resident_continuity_enabled":
      case "correct_resident_handoff":
      case "retry_resident_handoff":
        return {
          enabled: true,
          availability: "ready",
          handoff: {
            summary: "The launch explanation is the active work.",
            unresolvedThreads: ["Choose the final beta invitation."],
            commitments: ["Return with a concise identity proof."],
            explicitPreferences: ["Keep public language concrete."],
            sourceEventIds: ["mock-general-alice"],
            updatedAt: "2026-08-06T20:02:00Z",
            recordId: "handoff-luca",
            lineageRootId: "handoff-luca-root",
            revision: 4,
            pinnedOwnerCorrection: false,
          },
          job: null,
        };
      case "forget_resident_handoff":
        return {
          enabled: true,
          availability: "empty",
          handoff: null,
          job: null,
        };
      case "list_resident_documents": {
        const args = (payload ?? {}) as { residentPubkey?: string };
        if (!args.residentPubkey) {
          throw new Error(
            "mock list_resident_documents: missing residentPubkey",
          );
        }
        return buildResidentDocumentsInspector(args.residentPubkey);
      }
      case "read_resident_document": {
        const args = (payload ?? {}) as {
          residentPubkey?: string;
          target?: ResidentDocumentTarget;
        };
        if (!args.residentPubkey || !args.target) {
          throw new Error(
            "mock read_resident_document: missing residentPubkey or target",
          );
        }
        return readMockResidentDocument(args.residentPubkey, args.target);
      }
      case "write_resident_document": {
        const args = (payload ?? {}) as {
          residentPubkey?: string;
          target?: ResidentDocumentTarget;
          content?: string;
          expectedHash?: string | null;
        };
        if (!args.residentPubkey || !args.target) {
          throw new Error(
            "mock write_resident_document: missing residentPubkey or target",
          );
        }
        const receipt = writeMockResidentDocument(
          args.residentPubkey,
          args.target,
          args.content ?? "",
          args.expectedHash ?? null,
        );
        // Mirror the real Rust backend: a folder write invalidates the agents
        // queries. Reaches the app's `listen()` subscribers via the event
        // plugin, and any test-registered `__TAURI_INTERNALS__.listen` callback.
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("agents-data-changed", null);
        for (const cb of tauriEventListeners.get("agents-data-changed") ?? []) {
          cb();
        }
        return receipt;
      }
      case "list_resident_notebook_items":
        return {
          availability: "ready",
          items: notebookFixtureItems,
          nextCursor: null,
        };
      case "get_resident_notebook_item":
      case "get_resident_notebook_revision_history":
        return notebookDetail(
          (payload as { itemId?: string } | null)?.itemId ??
            "note-launch-language",
        );
      case "get_resident_journal_activity":
        return null;
      case "create_resident_journal_page":
      case "request_resident_journal_page_revision":
        return {
          jobId: "journal-fixture-job",
          state: "running",
          lastErrorCode: null,
          updatedAt: new Date().toISOString(),
          canCancel: true,
          canRetry: false,
        };
      case "cancel_resident_journal_page":
      case "retry_resident_journal_page":
        return true;
      case "correct_resident_memory_note":
      case "pin_resident_memory_note":
      case "annotate_resident_journal_page":
        return notebookDetail(
          (
            payload as {
              noteId?: string;
              pageId?: string;
              input?: { targetNoteId?: string; pageId?: string };
            } | null
          )?.noteId ??
            (payload as { pageId?: string } | null)?.pageId ??
            (
              payload as {
                input?: { targetNoteId?: string; pageId?: string };
              } | null
            )?.input?.targetNoteId ??
            (payload as { input?: { pageId?: string } } | null)?.input
              ?.pageId ??
            "note-launch-language",
        );
      case "archive_resident_notebook_item":
      case "forget_resident_notebook_item":
        return {
          availability: "ready",
          items: notebookFixtureItems,
          nextCursor: null,
        };
      case "mesh_installed_models":
        return mockMeshState.models;
      case "mesh_node_status":
        return meshNodeStatus(mockMeshState.nodeState, mockMeshState.nodeMode);
      case "mesh_start_node": {
        const req = (
          payload as { request?: { mode?: "serve" | "client" } } | null
        )?.request;
        mockMeshState.nodeState = "running";
        mockMeshState.nodeMode = req?.mode ?? "serve";
        return meshNodeStatus(mockMeshState.nodeState, mockMeshState.nodeMode);
      }
      case "mesh_stop_node":
        mockMeshState.nodeState = "off";
        mockMeshState.nodeMode = null;
        return meshNodeStatus("off", null);
      case "get_identity": {
        const isLost =
          !mockIdentityLostCleared && activeConfig?.mock?.identityLost === true;
        const isLocked =
          !mockIdentityLockedCleared &&
          activeConfig?.mock?.identityLocked === true;
        if (identity) {
          return {
            pubkey: identity.pubkey,
            display_name: identity.username,
            lost: false,
            locked: false,
          };
        }

        return { ...DEFAULT_MOCK_IDENTITY, lost: isLost, locked: isLocked };
      }
      case "sign_nostr_identity_binding": {
        const request = payload as {
          challengeId: string;
          expiresAt: string;
          nonce: string;
          origin: string;
          verificationCode: string;
        };
        const signDelayMs = activeConfig?.mock?.nostrBindSignDelayMs ?? 0;
        if (signDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, signDelayMs));
        }
        const activeIdentity = identity ?? DEFAULT_MOCK_IDENTITY;
        return JSON.stringify({
          id: "e2e-signed-nostr-binding",
          pubkey: activeIdentity.pubkey,
          created_at: 0,
          kind: 24243,
          tags: [
            ["challenge_id", request.challengeId],
            ["nonce", request.nonce],
            ["verification_code", request.verificationCode],
            ["origin", request.origin],
            ["expires_at", request.expiresAt],
          ],
          content: "",
          sig: "e2e-signed-nostr-binding",
        });
      }
      case "get_nsec": {
        const nsecSequence = activeConfig?.mock?.nsecErrors;
        if (nsecSequence && nsecSequence.length > 0) {
          const idx = Math.min(nsecCallCount, nsecSequence.length - 1);
          nsecCallCount++;
          const entry = nsecSequence[idx];
          if (entry !== null) {
            throw new Error(entry);
          }
          return "nsec1mock000000000000000000000000000000000000000000000000000000";
        }
        const nsecError = activeConfig?.mock?.nsecError;
        if (nsecError) {
          throw new Error(nsecError);
        }
        return "nsec1mock000000000000000000000000000000000000000000000000000000";
      }
      case "persist_current_identity": {
        // Persist the ephemeral key: clears only the lost flag. The locked flag
        // is cleared only by import_identity; production rejects
        // persist_current_identity when the identity is in the locked state.
        mockIdentityLostCleared = true;
        const currentPubkey = identity?.pubkey ?? DEFAULT_MOCK_IDENTITY.pubkey;
        const currentDisplayName =
          identity?.username ?? DEFAULT_MOCK_IDENTITY.display_name;
        return {
          pubkey: currentPubkey,
          display_name: currentDisplayName,
          lost: false,
          locked: false,
        };
      }
      case "import_identity":
        mockIdentityLostCleared = true;
        mockIdentityLockedCleared = true;
        return importMockIdentity(
          (payload as { nsec?: string } | null)?.nsec ?? "",
        );
      case "validate_repos_dir":
        // The browser harness has no host filesystem to validate. Treat the
        // seeded empty/default path as valid so Add Community can continue to
        // relay-policy discovery.
        return;
      case "apply_workspace": {
        const applyDelayMs = activeConfig?.mock?.applyCommunityDelayMs ?? 0;
        if (applyDelayMs > 0) {
          return new Promise((resolve) =>
            window.setTimeout(resolve, applyDelayMs),
          );
        }
        return;
      }
      case "get_profile":
        return handleGetProfile(activeConfig);
      case "update_profile":
        return handleUpdateProfile(
          payload as Parameters<typeof handleUpdateProfile>[0],
          activeConfig,
        );
      case "get_user_profile":
        return handleGetUserProfile(
          (payload as Parameters<typeof handleGetUserProfile>[0]) ?? {},
          activeConfig,
        );
      case "get_users_batch":
        return handleGetUsersBatch(
          payload as Parameters<typeof handleGetUsersBatch>[0],
          activeConfig,
        );
      case "get_user_notes":
        return handleGetUserNotes(
          payload as Parameters<typeof handleGetUserNotes>[0],
          activeConfig,
        );
      case "get_global_notes":
        return handleGetGlobalNotes(
          payload as Parameters<typeof handleGetGlobalNotes>[0],
          activeConfig,
        );
      case "get_notes_timeline":
        return handleGetNotesTimeline(
          payload as Parameters<typeof handleGetNotesTimeline>[0],
        );
      case "get_note":
        return handleGetNote(payload as Parameters<typeof handleGetNote>[0]);
      case "get_note_reactions":
        return handleGetNoteReactions();
      case "get_liked_notes":
        return handleGetLikedNotes();
      case "search_users":
        return handleSearchUsers(
          payload as Parameters<typeof handleSearchUsers>[0],
          activeConfig,
        );
      case "get_presence":
        return handleGetPresence(
          (payload as Parameters<typeof handleGetPresence>[0]) ?? {
            pubkeys: [],
          },
          activeConfig,
        );
      case "get_os_idle_seconds":
        // e2e runs headless with no OS idle API; the presence hook falls back
        // to in-app activity tracking.
        return null;
      case "get_git_identity":
        // Matches the "Thomas P" author on a mock snapshot commit so the
        // viewer-identity avatar attribution is exercised in e2e.
        return { name: "Thomas P", email: "thomasp@example.com" };
      case "get_project_repo_snapshot":
        return {
          latest_commit: {
            hash: "0123456789abcdef0123456789abcdef01234567",
            short_hash: "0123456",
            author_name: "Brain",
            author_email: "brain@example.com",
            timestamp: Math.floor(Date.now() / 1000) - 600,
            subject: "Add Trello board workflow details",
          },
          commits: [
            {
              hash: "0123456789abcdef0123456789abcdef01234567",
              short_hash: "0123456",
              author_name: "Brain",
              author_email: "brain@example.com",
              timestamp: Math.floor(Date.now() / 1000) - 600,
              subject: "Add Trello board workflow details",
            },
            {
              hash: "123456789abcdef0123456789abcdef012345678",
              short_hash: "1234567",
              author_name: "Thomas P",
              author_email: "thomasp@example.com",
              timestamp: Math.floor(Date.now() / 1000) - 1_800,
              subject: "Point project repository details at active branch",
            },
            {
              hash: "23456789abcdef0123456789abcdef0123456789",
              short_hash: "2345678",
              author_name: "Brain",
              author_email: "brain@example.com",
              timestamp: Math.floor(Date.now() / 1000) - 3_600,
              subject: "Make project repository-first",
            },
            {
              hash: "3456789abcdef0123456789abcdef0123456789a",
              short_hash: "3456789",
              author_name: "Git Importer",
              author_email: "git-importer@example.com",
              timestamp: Math.floor(Date.now() / 1000) - 7_200,
              subject: "Merge remote project history into local community",
            },
          ],
          contributors: [
            {
              name: "Brain",
              email: "brain@example.com",
              commit_count: 8,
              last_commit_at: Math.floor(Date.now() / 1000) - 600,
            },
            {
              name: "Thomas P",
              email: "thomasp@example.com",
              commit_count: 3,
              last_commit_at: Math.floor(Date.now() / 1000) - 1_800,
            },
            {
              name: "Git Importer",
              email: "git-importer@example.com",
              commit_count: 1,
              last_commit_at: Math.floor(Date.now() / 1000) - 7_200,
            },
          ],
          files: [
            {
              path: "desktop/src/features/projects/ui/ProjectDetailScreen.tsx",
              kind: "blob",
              size: 18420,
              preview_content:
                'export function ProjectDetailScreen() {\n  return <CommunityTabs defaultValue="files" />;\n}\n',
            },
            {
              path: "desktop/src/features/projects/ui/ProjectsView.tsx",
              kind: "blob",
              size: 16412,
              preview_content:
                "export function ProjectsView() {\n  return <ProjectsToolbar />;\n}\n",
            },
            {
              path: "desktop/src/features/projects/hooks.ts",
              kind: "blob",
              size: 9520,
              preview_content:
                "export function useProjectRepoSnapshotQuery(project) {\n  return useQuery({ queryKey: [project.id, 'repo-snapshot'] });\n}\n",
            },
            {
              path: "crates/buzz-relay/src/api/git/transport.rs",
              kind: "blob",
              size: 33120,
              preview_content:
                "// Smart HTTP git transport\n// Handles upload-pack and receive-pack for Buzz git repos.\n",
            },
          ],
        };
      case "get_project_local_repo_snapshot":
        return null;
      case "get_project_repo_diff":
        return {
          additions: 27,
          deletions: 4,
          files: [
            {
              path: "desktop/src/features/projects/ui/ProjectDetailScreen.tsx",
              additions: 18,
              deletions: 3,
              patch: [
                "@@ -1,6 +1,8 @@",
                ' import { Tabs } from "@/shared/ui/tabs";',
                "",
                "-function CommunityTabs() {",
                "+function CommunityTabs({ selectedCommitHash }) {",
                '+  const [selectedTab, setSelectedTab] = useState("overview");',
                "+",
                "   return (",
                '     <Tabs value="overview">',
                "       <ProjectTabsList />",
              ].join("\n"),
              truncated: false,
            },
            {
              path: "desktop/src/features/projects/hooks.ts",
              additions: 9,
              deletions: 1,
              patch: [
                "@@ -10,4 +10,12 @@",
                " export function useProjectQuery(projectId) {",
                "   return useQuery({ queryKey: [projectId] });",
                " }",
                "+",
                "+export function useProjectCommitDiffQuery(project, hash) {",
                '+  return useQuery({ queryKey: [project?.id, "commit-diff", hash] });',
                "+}",
              ].join("\n"),
              truncated: false,
            },
          ],
        };
      case "get_project_local_repo_diff":
        return null;
      case "get_project_repo_sync_status":
        return (
          window.__BUZZ_E2E_PROJECT_REPO_SYNC_STATUS__ ?? {
            local_path: null,
            local_branch: null,
            local_branches: [],
            local_head: null,
            local_short_head: null,
            remote_branch: "main",
            remote_head: "0123456789abcdef0123456789abcdef01234567",
            remote_short_head: "0123456",
            merge_base: "0123456789abcdef0123456789abcdef01234567",
            ahead_count: 0,
            behind_count: 0,
            has_uncommitted_changes: false,
            has_untracked_files: false,
            can_push: false,
            push_block_reason: "No local checkout found.",
            can_pull: false,
            pull_block_reason: "No local checkout found.",
          }
        );
      case "list_project_local_repositories":
        return [];
      case "push_project_local_repository": {
        const input = payload as { branchName?: string | null };
        const status = window.__BUZZ_E2E_PROJECT_REPO_SYNC_STATUS__;
        const branch = input.branchName ?? status?.remote_branch ?? "main";
        const commit =
          status?.local_head ?? "0123456789abcdef0123456789abcdef01234567";
        if (status) {
          status.remote_branch = branch;
          status.remote_head = commit;
          status.remote_short_head = commit.slice(0, 7);
          status.ahead_count = 0;
          status.can_push = false;
          status.push_block_reason = "Local branch is already pushed.";
        }
        return {
          pushed: true,
          message: `Pushed ${branch} to remote.`,
          branch,
          commit,
          merge_base:
            status?.merge_base ?? "0123456789abcdef0123456789abcdef01234567",
        };
      }
      case "pull_project_local_repository":
        return {
          pulled: true,
          message: "Pulled main from remote.",
        };
      case "clone_project_repository": {
        const path = "/tmp/buzz/REPOS/mock-project";
        const commit = "0123456789abcdef0123456789abcdef01234567";
        window.__BUZZ_E2E_PROJECT_REPO_SYNC_STATUS__ = {
          local_path: path,
          local_branch: "main",
          local_branches: ["main"],
          local_head: commit,
          local_short_head: commit.slice(0, 7),
          remote_branch: "main",
          remote_head: commit,
          remote_short_head: commit.slice(0, 7),
          merge_base: commit,
          ahead_count: 0,
          behind_count: 0,
          has_uncommitted_changes: false,
          has_untracked_files: false,
          can_push: false,
          push_block_reason: "Local branch is already pushed.",
          can_pull: false,
          pull_block_reason: "Local branch is up to date.",
        };
        return {
          path,
          cloned: true,
          message: "Cloned repository.",
        };
      }
      case "create_project_remote_branch": {
        const input = payload as {
          cloneUrl: string;
          expectedCommit: string;
          newBranch: string;
          sourceBranch: string;
        };
        const dtag = new URL(input.cloneUrl).pathname
          .split("/")
          .filter(Boolean)
          .at(-1)
          ?.replace(/\.git$/, "");
        const repoState = getMockProjectEventStore().find(
          (event) =>
            event.kind === KIND_REPO_STATE &&
            event.tags.some((tag) => tag[0] === "d" && tag[1] === dtag),
        );
        if (repoState) {
          repoState.tags = repoState.tags.filter(
            (tag) => tag[0] !== `refs/heads/${input.newBranch}`,
          );
          repoState.tags.push([
            `refs/heads/${input.newBranch}`,
            input.expectedCommit,
          ]);
          repoState.created_at = Math.floor(Date.now() / 1000);
        }
        if (dtag) {
          writeMockProjectBranch(dtag, input.newBranch, input.expectedCommit);
        }
        return {
          branch: input.newBranch,
          commit: input.expectedCommit,
          message: `Created branch ${input.newBranch} from ${input.sourceBranch}.`,
        };
      }
      case "delete_project_remote_branch": {
        const input = payload as {
          branch: string;
          cloneUrl: string;
          expectedCommit: string;
        };
        const dtag = new URL(input.cloneUrl).pathname
          .split("/")
          .filter(Boolean)
          .at(-1)
          ?.replace(/\.git$/, "");
        const repoState = getMockProjectEventStore().find(
          (event) =>
            event.kind === KIND_REPO_STATE &&
            event.tags.some((tag) => tag[0] === "d" && tag[1] === dtag),
        );
        if (repoState) {
          repoState.tags = repoState.tags.filter(
            (tag) => tag[0] !== `refs/heads/${input.branch}`,
          );
          repoState.created_at = Math.floor(Date.now() / 1000);
        }
        if (dtag) {
          writeMockProjectBranch(dtag, input.branch, null);
        }
        return {
          branch: input.branch,
          commit: input.expectedCommit,
          message: `Deleted branch ${input.branch}.`,
        };
      }
      case "sign_project_pull_request_review_request": {
        const { input } = payload as {
          input: {
            pullRequestId: string;
            repoAddress: string;
            reviewerLabel: string;
            reviewers: string[];
            targetOwner: string;
          };
        };
        const event = createMockEvent(
          KIND_TEXT_NOTE,
          `Requested a review from ${input.reviewerLabel}`,
          [
            ["e", input.pullRequestId, "", "root"],
            ["a", input.repoAddress],
            ...input.reviewers.map((reviewer) => ["p", reviewer]),
            ["t", "review-request"],
          ],
          input.targetOwner,
        );
        window.__BUZZ_E2E_SIGNED_EVENTS__?.push({
          content: event.content,
          kind: event.kind,
          tags: event.tags,
        });
        getMockProjectEventStore().push(event);
        return null;
      }
      case "publish_project_pull_request_merged_status": {
        const { input } = payload as {
          input: { statusEvent: string; targetOwner: string };
        };
        const event = JSON.parse(input.statusEvent) as RelayEvent;
        if (event.pubkey !== input.targetOwner) {
          throw new Error("mock merged status owner mismatch");
        }
        getMockProjectEventStore().push(event);
        return null;
      }
      case "merge_project_pull_request": {
        const { input } = payload as {
          input: {
            expectedCommit: string;
            pullRequestAuthor: string;
            pullRequestId: string;
            repoAddress: string;
            sourceBranch: string;
            statusCreatedAt: number;
            targetBranch: string;
            targetOwner: string;
          };
        };
        const normalizedTargetOwner = input.targetOwner.toLowerCase();
        const canSignAsOwner =
          (identity?.pubkey ?? MOCK_IDENTITY_PUBKEY).toLowerCase() ===
            normalizedTargetOwner ||
          mockManagedAgents.some(
            (agent) => agent.pubkey.toLowerCase() === normalizedTargetOwner,
          );
        if (!canSignAsOwner) {
          throw new Error(
            "Only the repository owner or the owner of its managed agent can merge pull requests.",
          );
        }
        if (window.__BUZZ_E2E_PROJECT_MERGE_ERROR__) {
          throw window.__BUZZ_E2E_PROJECT_MERGE_ERROR__;
        }
        const mergeCommit = "abcdef0123456789abcdef0123456789abcdef01";
        const statusEvent = createMockEvent(
          KIND_GIT_STATUS_MERGED,
          "",
          [
            ["e", input.pullRequestId, "", "root"],
            ["a", input.repoAddress],
            ["p", input.targetOwner],
            ["p", input.pullRequestAuthor],
            ["merge-commit", mergeCommit],
            ["r", mergeCommit],
          ],
          input.targetOwner,
          input.statusCreatedAt,
        );
        window.__BUZZ_E2E_SIGNED_EVENTS__?.push({
          content: statusEvent.content,
          kind: statusEvent.kind,
          tags: statusEvent.tags,
        });
        const rejectionIndex =
          window.__BUZZ_E2E_REJECT_PROJECT_EVENT_KINDS__?.indexOf(
            statusEvent.kind,
          ) ?? -1;
        let statusPublicationError: string | null = null;
        if (rejectionIndex >= 0) {
          window.__BUZZ_E2E_REJECT_PROJECT_EVENT_KINDS__?.splice(
            rejectionIndex,
            1,
          );
          statusPublicationError = "mock project event rejection";
        } else {
          getMockProjectEventStore().push(statusEvent);
        }
        return {
          message: "Merged feature into main.",
          merge_commit: mergeCommit,
          status_event: JSON.stringify(statusEvent),
          status_publication_error: statusPublicationError,
        };
      }
      case "open_project_merge_recovery_terminal": {
        const { input } = payload as {
          input: { expectedCommit: string };
        };
        return {
          path: "/tmp/buzz/REPOS/buzz",
          cloned: false,
          recoveryRef: `refs/buzz/merge-recovery/${input.expectedCommit}`,
          targetRef: `refs/buzz/merge-recovery-target/${"f".repeat(40)}`,
        };
      }
      case "open_project_terminal":
        return {
          path: "/tmp/buzz/REPOS/buzz",
          cloned: false,
        };
      case "get_relay_ws_url":
        return getRelayWsUrl(activeConfig);
      case "get_default_relay_url":
        return getRelayWsUrl(activeConfig);
      case "get_legacy_workspace_storage":
        return {
          workspaces: null,
          activeWorkspaceId: null,
          onboardingCompletions: [],
        };
      case "take_pending_community_deep_link":
        // Mirrors the Rust queue: peek the head; acknowledge removes it.
        return mockPendingCommunityDeepLinks[0] ?? null;
      case "acknowledge_pending_community_deep_link": {
        const { id } = payload as { id: string };
        const index = mockPendingCommunityDeepLinks.findIndex(
          (pending) => pending.id === id,
        );
        if (index === -1) {
          return false;
        }
        mockPendingCommunityDeepLinks.splice(index, 1);
        return true;
      }
      case "get_relay_http_url":
        return getRelayHttpUrl(activeConfig);
      case "relay_requires_membership":
        return activeConfig?.mock?.relayRequiresMembership ?? false;
      case "get_claude_api_connection":
        return { connected: false };
      case "connect_claude_api_key":
        return { connected: true };
      case "disconnect_claude_api_key":
        return { connected: false };
      case "list_runtime_connection_status":
        return [
          {
            statusId: "claude-code",
            runtimeId: "claude_code",
            label: "Claude Code",
            executable: "/usr/local/bin/claude",
            version: "verified",
            readiness: "ready",
            authentication: "ready",
            lastVerifiedAt: "2026-08-09T00:00:00Z",
            reason: null,
          },
          {
            statusId: "codex",
            runtimeId: "codex",
            label: "Codex",
            executable: "/usr/local/bin/codex",
            version: "verified",
            readiness: "ready",
            authentication: "ready",
            lastVerifiedAt: "2026-08-09T00:00:00Z",
            reason: null,
          },
          {
            statusId: "hermes:default",
            runtimeId: "hermes",
            label: "Hermes",
            executable: "/Users/riley/.local/bin/hermes",
            version: "native profile",
            readiness: "ready",
            authentication: "not_applicable",
            lastVerifiedAt: "2026-08-09T00:00:00Z",
            reason: null,
          },
          {
            statusId: "openclaw:main",
            runtimeId: "openclaw",
            label: "OpenClaw",
            executable: "/usr/local/bin/openclaw",
            version: null,
            readiness: "degraded",
            authentication: "not_applicable",
            lastVerifiedAt: null,
            reason: "Gateway is currently offline.",
          },
        ];
      case "list_runtime_owned_mcp_catalog":
        return [
          {
            runtimeId: "claude_code",
            label: "Claude Code",
            source: "Claude Code user configuration",
            status: "configured",
            servers: [{ name: "memory", status: "configured" }],
            reason: null,
          },
          {
            runtimeId: "codex",
            label: "Codex",
            source: "Codex user configuration",
            status: "configured",
            servers: [{ name: "filesystem", status: "configured" }],
            reason: null,
          },
          {
            runtimeId: "hermes",
            label: "Hermes",
            source: null,
            status: "unsupported",
            servers: [],
            reason:
              "Polyphonic does not currently have a safe read-only MCP reader for this runtime.",
          },
          {
            runtimeId: "openclaw",
            label: "OpenClaw",
            source: null,
            status: "unsupported",
            servers: [],
            reason:
              "Polyphonic does not currently have a safe read-only MCP reader for this runtime.",
          },
        ];
      case "list_capability_skills": {
        const error = activeConfig?.mock?.capabilitySkillsError;
        if (error) throw new Error(error);
        return (activeConfig?.mock?.capabilitySkills ?? []).map(
          ({ content: _content, ...skill }) => structuredClone(skill),
        );
      }
      case "read_capability_skill": {
        const error = activeConfig?.mock?.capabilitySkillsError;
        if (error) throw new Error(error);
        const { skillId } = payload as { skillId: string };
        const skill = activeConfig?.mock?.capabilitySkills?.find(
          (candidate) => candidate.skillId === skillId,
        );
        if (!skill) throw new Error("Skill is no longer available.");
        return structuredClone(skill);
      }
      case "list_connected_runtime_sessions": {
        const delayMs = activeConfig?.mock?.runtimeSessionsDelayMs ?? 0;
        if (delayMs > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        }
        const injectedFailure =
          activeConfig?.mock?.runtimeSessionListErrors?.shift();
        if (injectedFailure) throw new Error(injectedFailure);
        const { runtimeId } = payload as {
          runtimeId: "claude_code" | "codex" | "hermes" | "openclaw";
        };
        if (runtimeId !== "claude_code" && runtimeId !== "codex") {
          return {
            runtimeId,
            sourceStatus: "unsupported",
            sessions: [],
            totalSessionCount: 0,
            truncated: false,
          };
        }
        const runtimeLabel = runtimeId === "codex" ? "Codex" : "Claude Code";
        return {
          runtimeId,
          sourceStatus: "current",
          sessions: [
            {
              sessionId: `session-${runtimeId}-checkpoint`,
              title: "Shape the runtime-session context checkpoint",
              preview:
                "Keep the handoff bounded, visible, and separate from provider session authority.",
              visibleMessageCount: 14,
              updatedAt: "2026-08-28T14:30:00Z",
              available: true,
            },
            {
              sessionId: `session-${runtimeId}-sidebar`,
              title: "Refine the Polyphonic left rail",
              preview:
                "Installed runtimes should feel native to the existing conversation navigation.",
              visibleMessageCount: 8,
              updatedAt: "2026-08-27T19:10:00Z",
              available: true,
            },
          ],
          totalSessionCount: 2,
          truncated: false,
          runtimeLabel,
        };
      }
      case "attach_connected_runtime_session":
        return null;
      case "get_connected_runtime_session_context": {
        const delayMs = activeConfig?.mock?.runtimeSessionContextDelayMs ?? 0;
        if (delayMs > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        }
        const { input } = payload as {
          input: {
            runtimeId: "claude_code" | "codex";
            sessionId: string;
          };
        };
        const runtimeLabel =
          input.runtimeId === "codex" ? "Codex" : "Claude Code";
        return {
          runtimeId: input.runtimeId,
          runtimeLabel,
          sessionId: input.sessionId,
          title: input.sessionId.endsWith("sidebar")
            ? "Refine the Polyphonic left rail"
            : "Shape the runtime-session context checkpoint",
          summary:
            "14 visible messages were indexed. Selected visible excerpts:\n\n- Make installed runtimes visible in the left rail.\n\n- Start a new Polyphonic conversation with a bounded, visible summary.",
          visibleMessageCount: 14,
          updatedAt: "2026-08-28T14:30:00Z",
        };
      }
      case "list_luca_mcp_registry":
        return structuredClone(mockLucaMcpRegistry);
      case "save_luca_mcp_connection": {
        const { input } = payload as { input: SaveLucaMcpConnectionInputV1 };
        const connectionId =
          input.connectionId ??
          `22222222-2222-4222-8222-${String(mockMcpConnectionSequence++).padStart(12, "0")}`;
        const existing = mockLucaMcpRegistry.connections.find(
          (connection) => connection.connectionId === connectionId,
        );
        const timestamp = "2026-08-09T00:01:00Z";
        const connection = {
          schemaVersion: 1 as const,
          connectionId,
          name: input.name,
          transport: "stdio" as const,
          command: input.command,
          args: [...input.args],
          enabled: input.enabled,
          environment: input.environment.map((binding, index) => {
            if (binding.kind === "secret") {
              const retained = existing?.environment.find(
                (candidate) =>
                  candidate.kind === "secret" &&
                  candidate.name === binding.name,
              );
              return {
                name: binding.name,
                kind: "secret" as const,
                secretRef:
                  binding.value == null && retained?.secretRef
                    ? retained.secretRef
                    : `luca-mcp-secret:mock-${connectionId}-${index}`,
              };
            }
            return {
              name: binding.name,
              kind: "plain" as const,
              value: binding.value ?? "",
            };
          }),
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
        };
        mockLucaMcpRegistry.connections = [
          ...mockLucaMcpRegistry.connections.filter(
            (candidate) => candidate.connectionId !== connectionId,
          ),
          connection,
        ];
        mockLucaMcpRegistry.health = [
          ...mockLucaMcpRegistry.health.filter(
            (health) => health.connectionId !== connectionId,
          ),
          {
            connectionId,
            readiness: input.enabled ? "untested" : "disabled",
            toolCount: null,
            lastTestedAt: null,
            errorCode: null,
            diagnostic: null,
          },
        ];
        return structuredClone(mockLucaMcpRegistry);
      }
      case "test_luca_mcp_connection": {
        const { connectionId } = payload as { connectionId: string };
        const connection = mockLucaMcpRegistry.connections.find(
          (candidate) => candidate.connectionId === connectionId,
        );
        if (!connection) throw new Error("MCP connection does not exist");
        const health = {
          connectionId,
          readiness: connection.enabled
            ? ("ready" as const)
            : ("disabled" as const),
          toolCount: connection.enabled ? 3 : null,
          lastTestedAt: "2026-08-09T00:02:00Z",
          errorCode: null,
          diagnostic: connection.enabled
            ? "MCP initialize and tools/list succeeded."
            : "MCP connection is disabled.",
        };
        mockLucaMcpRegistry.health = [
          ...mockLucaMcpRegistry.health.filter(
            (candidate) => candidate.connectionId !== connectionId,
          ),
          health,
        ];
        return health;
      }
      case "delete_luca_mcp_connection": {
        const { connectionId } = payload as { connectionId: string };
        mockLucaMcpRegistry.connections =
          mockLucaMcpRegistry.connections.filter(
            (connection) => connection.connectionId !== connectionId,
          );
        mockLucaMcpRegistry.grants = mockLucaMcpRegistry.grants.filter(
          (grant) => grant.connectionId !== connectionId,
        );
        mockLucaMcpRegistry.health = mockLucaMcpRegistry.health.filter(
          (health) => health.connectionId !== connectionId,
        );
        return structuredClone(mockLucaMcpRegistry);
      }
      case "set_agent_mcp_grant": {
        const { connectionId, residentPubkey, granted } = payload as {
          connectionId: string;
          residentPubkey: string;
          granted: boolean;
        };
        mockLucaMcpRegistry.grants = mockLucaMcpRegistry.grants.filter(
          (grant) =>
            grant.connectionId !== connectionId ||
            grant.residentPubkey !== residentPubkey,
        );
        if (granted) {
          mockLucaMcpRegistry.grants.push({
            schemaVersion: 1,
            connectionId,
            residentPubkey,
            grantedAt: "2026-08-09T00:03:00Z",
          });
        }
        return structuredClone(mockLucaMcpRegistry);
      }
      // Read-only companion defaults for the real Agents settings entry in
      // browser fixtures. No source access or background work is active.
      case "get_companion_awareness":
        return {
          availability: "ready",
          paused: true,
          collectionRunning: false,
          revision: 0,
          grants: [],
          truncated: false,
        };
      case "get_companion_initiative":
        return {
          availability: "ready",
          executionPaused: false,
          nativeChannelAvailable: false,
          actualModelExecutionVerified: false,
          policy: {
            revision: 0,
            enabled: false,
            paused: true,
            allow_local_creations: false,
            allow_outreach: false,
          },
        };
      case "list_companion_selected_sources":
      case "list_companion_native_profiles":
      case "list_companion_machine_sources":
      case "list_companion_browser_profiles":
        return [];
      // Browser routing proof only: native consent/picker is treated as cancel.
      // This fixture never grants access or claims native discovery succeeded.
      case "follow_companion_work":
      case "pick_companion_native_profile":
        return null;
      case "discover_acp_providers":
        return handleDiscoverAcpRuntimes(activeConfig);
      case "discover_native_residents":
        if (activeConfig?.mock?.nativeResidentDiscoveryError) {
          throw new Error(activeConfig.mock.nativeResidentDiscoveryError);
        }
        return (
          activeConfig?.mock?.nativeResidentDiscovery ??
          getOnboardingLabNativeDiscovery() ?? {
            runtimes: [
              {
                nativeType: "hermes",
                status: "absent",
                message: "No additional Hermes profiles found in this preview.",
                candidates: [],
              },
              {
                nativeType: "openclaw",
                status: "absent",
                message: "No additional OpenClaw agents found in this preview.",
                candidates: [],
              },
            ],
          }
        );
      case "discover_acp_auth_methods":
        return handleDiscoverAcpAuthMethods(
          payload as { runtimeId?: string },
          activeConfig,
        );
      case "connect_acp_runtime":
        return handleConnectAcpRuntime(
          payload as { request?: { runtimeId?: string; methodId?: string } },
          activeConfig,
        );
      case "install_acp_runtime":
        return handleInstallAcpRuntime(
          payload as { runtimeId?: string },
          activeConfig,
        );
      case "discover_backend_providers":
        return [];
      case "probe_backend_provider":
        return { ok: false, error: "mock: no providers available" };
      case "discover_managed_agent_prereqs":
        return handleDiscoverManagedAgentPrereqs(
          payload as Parameters<typeof handleDiscoverManagedAgentPrereqs>[0],
          activeConfig,
        );
      case "get_channels":
        return handleGetChannels(activeConfig);
      case "get_feed":
        return handleGetFeed(
          (payload as Parameters<typeof handleGetFeed>[0]) ?? {},
          activeConfig,
        );
      case "get_luca_owner_inbox":
        return handleGetLucaOwnerInbox(
          (payload as Parameters<typeof handleGetLucaOwnerInbox>[0]) ?? {},
          activeConfig,
        );
      case "list_relay_agents":
        return handleListRelayAgents(activeConfig);
      case "list_personas":
        return handleListPersonas();
      case "create_persona":
        return handleCreatePersona(
          payload as Parameters<typeof handleCreatePersona>[0],
        );
      case "update_persona":
        return handleUpdatePersona(
          payload as Parameters<typeof handleUpdatePersona>[0],
        );
      case "delete_persona":
        return handleDeletePersona(
          payload as Parameters<typeof handleDeletePersona>[0],
        );
      case "reconcile_inbound_persona_event": {
        const nostrEvent = JSON.parse(
          (payload as { eventJson: string }).eventJson,
        ) as {
          kind: number;
          tags: string[][];
          content: string;
          created_at: number;
        };
        if (nostrEvent.kind === 30175) {
          // Persona upsert — parse content and upsert into mockPersonas by d-tag
          const dTag = nostrEvent.tags.find((t) => t[0] === "d")?.[1];
          if (dTag) {
            const content = JSON.parse(nostrEvent.content) as {
              display_name?: string;
              system_prompt?: string;
            };
            const now = new Date().toISOString();
            const existing = mockPersonas.find((p) => p.id === dTag);
            if (existing) {
              existing.display_name =
                content.display_name ?? existing.display_name;
              existing.system_prompt =
                content.system_prompt ?? existing.system_prompt;
              existing.updated_at = now;
            } else {
              mockPersonas.push({
                id: dTag,
                display_name: content.display_name ?? dTag,
                avatar_url: null,
                system_prompt: content.system_prompt ?? "",
                is_builtin: false,
                is_active: true,
                env_vars: {},
                created_at: now,
                updated_at: now,
              });
            }
          }
        } else if (nostrEvent.kind === 5) {
          // Tombstone — extract d-tag from a-tag "30175:<pubkey>:<d_tag>" and remove
          const aTagValue = nostrEvent.tags.find((t) => t[0] === "a")?.[1];
          if (aTagValue) {
            const dTag = aTagValue.split(":")[2];
            if (dTag) {
              mockPersonas = mockPersonas.filter((p) => p.id !== dTag);
            }
          }
        }
        // Mirror the real Rust backend: emit "agents-data-changed" after reconcile.
        for (const cb of tauriEventListeners.get("agents-data-changed") ?? []) {
          cb();
        }
        return undefined;
      }
      case "set_persona_active":
        return handleSetPersonaActive(
          payload as Parameters<typeof handleSetPersonaActive>[0],
        );
      case "list_teams":
        return handleListTeams();
      case "create_team":
        return handleCreateTeam(
          payload as Parameters<typeof handleCreateTeam>[0],
        );
      case "update_team":
        return handleUpdateTeam(
          payload as Parameters<typeof handleUpdateTeam>[0],
        );
      case "delete_team":
        return handleDeleteTeam(
          payload as Parameters<typeof handleDeleteTeam>[0],
        );
      case "export_team_to_json":
        return handleExportTeamToJson(payload as { id: string });
      case "pick_team_directory":
        return handlePickTeamDirectory();
      case "install_team_from_directory":
        return handleInstallTeamFromDirectory(
          payload as Parameters<typeof handleInstallTeamFromDirectory>[0],
        );
      case "sync_team_directory":
        return handleSyncTeamDirectory(
          payload as Parameters<typeof handleSyncTeamDirectory>[0],
        );
      case "parse_team_file":
        return handleParseTeamFile();
      case "export_agent_snapshot":
        // Mimics the save-to-disk path: report success without a real dialog.
        // Specs assert invocation via __BUZZ_E2E_COMMANDS__.
        return true;
      case "encode_agent_snapshot_for_send": {
        // Return a minimal PNG-shaped payload so the send flow can proceed
        // through upload_media_bytes without a real Rust encode step.
        // Optional encodeDelayMs lets specs observe the "preparing" phase before
        // the upload begins.
        const encodeDelayMs = activeConfig?.mock?.encodeDelayMs ?? 0;
        if (encodeDelayMs > 0) {
          await new Promise((resolve) =>
            window.setTimeout(resolve, encodeDelayMs),
          );
        }
        return {
          fileBytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
          fileName: "e2e-agent.agent.png",
        };
      }
      case "preview_agent_snapshot_import": {
        // Return a minimal preview — no writes performed.
        return {
          displayName: "Imported Agent",
          systemPrompt: null,
          avatarUrl: null,
          memoryLevel: "none",
          memoryEntryCount: 0,
          hasSourceAllowlist: false,
          sourceAllowlistCount: 0,
        };
      }
      case "confirm_agent_snapshot_import": {
        // Return a successful import result with fresh synthetic keys.
        const importResult = {
          displayName: "Imported Agent",
          newPubkey:
            "e2e000000000000000000000000000000000000000000000000000000000000ff",
          personaId: `e2e-persona-${Date.now()}`,
          memoryWritten: 0,
          memoryTotal: 0,
          memoryErrors: [],
          profileSyncError: null,
        };
        return importResult;
      }
      case "export_team_snapshot":
        // Mimics the save-to-disk path: report success without a real dialog.
        return true;
      case "encode_team_snapshot_for_send": {
        // Return a minimal PNG-shaped payload so the send flow can proceed
        // through upload_media_bytes without a real Rust encode step.
        const encodeDelayMs = activeConfig?.mock?.encodeDelayMs ?? 0;
        if (encodeDelayMs > 0) {
          await new Promise((resolve) =>
            window.setTimeout(resolve, encodeDelayMs),
          );
        }
        return {
          fileBytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
          fileName: "e2e-team.team.png",
        };
      }
      case "preview_team_snapshot_import": {
        // Return a minimal preview — no writes performed.
        const previewHasAllowlist =
          activeConfig?.mock?.teamSnapshotPreviewHasSourceAllowlist ?? false;
        return {
          name: "Imported Team",
          description: null,
          instructions: null,
          members: [
            {
              displayName: "Team Member",
              systemPrompt: null,
              avatarUrl: null,
              hasSourceAllowlist: previewHasAllowlist,
              sourceAllowlistCount: previewHasAllowlist ? 3 : 0,
            },
          ],
          hasSourceAllowlist: previewHasAllowlist,
        };
      }
      case "confirm_team_snapshot_import": {
        // Sequenced failure injection: fail once, then succeed (retry test).
        const confirmSequence = activeConfig?.mock?.teamSnapshotConfirmErrors;
        if (confirmSequence && confirmSequence.length > 0) {
          const idx = Math.min(
            teamSnapshotConfirmCallCount,
            confirmSequence.length - 1,
          );
          teamSnapshotConfirmCallCount++;
          const entry = confirmSequence[idx];
          if (entry !== null) {
            throw new Error(entry);
          }
        }
        // Return a successful import result with fresh synthetic keys.
        // The nested `team` uses snake_case (Rust TeamRecord has no rename_all);
        // the outer struct and members use camelCase (their Rust types do).
        const importTs = Date.now();
        return {
          team: {
            id: `e2e-team-${importTs}`,
            name: "Imported Team",
            description: null,
            persona_ids: [`e2e-persona-${importTs}`],
            instructions: null,
            is_builtin: false,
            source_dir: null,
            is_symlink: false,
            symlink_target: null,
            version: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          personaIds: [`e2e-persona-${importTs}`],
          members: [
            {
              displayName: "Team Member",
              pubkey:
                "e2e000000000000000000000000000000000000000000000000000000000000ee",
              personaId: `e2e-persona-${importTs}`,
              memoryWritten: 0,
              memoryTotal: 0,
              memoryErrors: [],
              profileSyncError: null,
            },
          ],
        };
      }
      case "list_managed_agents":
        return handleListManagedAgents(activeConfig);
      // Additive: the boot path asks this before the first render whenever the
      // init-script global is absent, and an unhandled command throws here.
      // The config field answers for the command specifically, so a spec can
      // drive the command fallback and the pre-paint global independently.
      // With neither set this is a returning owner — what every existing
      // spec's seeded theme expects.
      case "is_first_run":
        return (
          activeConfig?.mock?.firstRun ??
          (window as Window & { __BUZZ_FIRST_RUN__?: unknown })
            .__BUZZ_FIRST_RUN__ === true
        );
      case "get_resident_capability_settings":
        return mockResidentCapabilitySettings;
      case "set_polyphonic_onboarding_status":
        return {
          chapter: String(
            (payload as { chapter?: unknown }).chapter ?? "welcome",
          ),
          completed: (payload as { completed?: unknown }).completed === true,
          updatedAt: new Date().toISOString(),
        };
      case "set_household_access_level": {
        const level = (
          payload as {
            level: typeof mockResidentCapabilitySettings.householdDefault;
          }
        ).level;
        mockResidentCapabilitySettings = {
          ...mockResidentCapabilitySettings,
          householdDefault: level,
        };
        return mockResidentCapabilitySettings;
      }
      case "set_resident_access_level": {
        const input = payload as {
          residentPubkey: string;
          level: typeof mockResidentCapabilitySettings.householdDefault | null;
        };
        const residentAccess = {
          ...mockResidentCapabilitySettings.residentAccess,
        };
        if (input.level) residentAccess[input.residentPubkey] = input.level;
        else delete residentAccess[input.residentPubkey];
        mockResidentCapabilitySettings = {
          ...mockResidentCapabilitySettings,
          residentAccess,
        };
        return mockResidentCapabilitySettings;
      }
      case "revoke_resident_capability_grant": {
        const grantId = (payload as { grantId: string }).grantId;
        mockResidentCapabilitySettings = {
          ...mockResidentCapabilitySettings,
          grants: mockResidentCapabilitySettings.grants.filter(
            (grant) => grant.grantId !== grantId,
          ),
        };
        return mockResidentCapabilitySettings;
      }
      case "revoke_permission_rule": {
        const ruleId = (payload as { ruleId: string }).ruleId;
        mockResidentCapabilitySettings = {
          ...mockResidentCapabilitySettings,
          rules: mockResidentCapabilitySettings.rules.filter(
            (rule) => rule.rule_id !== ruleId,
          ),
        };
        return mockResidentCapabilitySettings;
      }
      case "get_resident_runtime_tier": {
        const residentPubkey = (payload as { residentPubkey: string })
          .residentPubkey;
        const agent = mockManagedAgents.find(
          (candidate) => candidate.pubkey === residentPubkey,
        );
        const family = mockRuntimeFamily(agent?.agent_command ?? null);
        return {
          family,
          control:
            family === "claude_code"
              ? "native_mode"
              : family === "codex"
                ? "native_policy"
                : "advisory",
          level:
            mockResidentCapabilitySettings.residentAccess[residentPubkey] ??
            mockResidentCapabilitySettings.householdDefault,
        };
      }
      case "list_repository_connection_proposals":
        return [];
      case "authorize_repository_connection_proposal":
        throw new Error(
          "This repository connection request is no longer waiting.",
        );
      case "finish_repository_connection_proposal":
        return false;
      case "prepare_native_resident_import":
      case "import_native_resident":
        throw new Error(
          "A native import review is not available in this preview.",
        );
      case "list_resident_proposals":
        return [];
      case "authorize_resident_proposal":
        throw new Error("This resident setup request is no longer waiting.");
      case "finish_resident_proposal":
        return false;
      case "get_hermes_runtime_selection": {
        const error =
          activeConfig?.mock?.hermesRuntimeSelectionReadErrors?.shift();
        if (error) throw new Error(error);
        return { ...mockHermesRuntimeSelection };
      }
      case "choose_hermes_runtime_selection": {
        const result =
          activeConfig?.mock?.hermesRuntimeSelectionChooseResults?.shift();
        if (result && "error" in result) throw new Error(result.error);
        if (!result) return null;
        mockHermesRuntimeSelection = { ...result };
        return { ...mockHermesRuntimeSelection };
      }
      case "clear_hermes_runtime_selection": {
        const error =
          activeConfig?.mock?.hermesRuntimeSelectionClearErrors?.shift();
        if (error) throw new Error(error);
        mockHermesRuntimeSelection = { ...automaticHermesSelection };
        return { ...mockHermesRuntimeSelection };
      }
      case "get_operator_forge_settings": {
        if (activeConfig?.mock?.operatorForgeSettingsError) {
          throw new Error(activeConfig.mock.operatorForgeSettingsError);
        }
        const sequence =
          activeConfig?.mock?.operatorForgeRuntimeOptionsSequence;
        if (sequence?.length) {
          const runtimeOptions =
            sequence[
              Math.min(operatorSettingsDiscoveryCount++, sequence.length - 1)
            ];
          return {
            preferences: mockOperatorPreferences,
            runtimeOptions,
            recommendation:
              runtimeOptions.find((option) => option.recommended)?.target ??
              runtimeOptions[0]?.target ??
              null,
          };
        }
        const runtimeOptions = [
          {
            target: { kind: "managed", runtimeId: "codex" },
            label: "Codex",
            readiness: "ready",
            reason: null,
            recommended: false,
          },
          {
            target: { kind: "managed", runtimeId: "claude" },
            label: "Claude Code",
            readiness: "setup_required",
            reason: "Sign in to continue.",
            recommended: false,
          },
          {
            target: { kind: "native", runtime: "hermes" },
            label: "Hermes",
            readiness: "ready",
            reason: null,
            recommended: true,
          },
          {
            target: { kind: "native", runtime: "openclaw" },
            label: "OpenClaw",
            readiness: "ready",
            reason: null,
            recommended: false,
          },
        ];
        return {
          preferences: mockOperatorPreferences,
          runtimeOptions,
          recommendation: { kind: "native", runtime: "hermes" },
        };
      }
      case "save_operator_forge_preferences": {
        const input = (payload as { input: typeof mockOperatorPreferences })
          .input;
        mockOperatorPreferences = {
          ...mockOperatorPreferences,
          ...input,
          updatedAt: new Date().toISOString(),
        };
        const recommendation =
          mockOperatorPreferences.runtimeConfirmed &&
          mockOperatorPreferences.defaultRuntimeTarget
            ? mockOperatorPreferences.defaultRuntimeTarget
            : ({ kind: "native", runtime: "hermes" } as const);
        return {
          preferences: mockOperatorPreferences,
          runtimeOptions: [
            {
              target: { kind: "managed", runtimeId: "codex" },
              label: "Codex",
              readiness: "ready",
              reason: null,
              recommended:
                recommendation.kind === "managed" &&
                recommendation.runtimeId === "codex",
            },
            {
              target: { kind: "managed", runtimeId: "claude" },
              label: "Claude Code",
              readiness: "setup_required",
              reason: "Sign in to continue.",
              recommended:
                recommendation.kind === "managed" &&
                recommendation.runtimeId === "claude",
            },
            {
              target: { kind: "native", runtime: "hermes" },
              label: "Hermes",
              readiness: "ready",
              reason: null,
              recommended:
                recommendation.kind === "native" &&
                recommendation.runtime === "hermes",
            },
            {
              target: { kind: "native", runtime: "openclaw" },
              label: "OpenClaw",
              readiness: "ready",
              reason: null,
              recommended:
                recommendation.kind === "native" &&
                recommendation.runtime === "openclaw",
            },
          ],
          recommendation,
        };
      }
      case "list_native_provisioning_transactions":
        return mockNativeProvisioningTransactions;
      case "preview_native_agent_provisioning": {
        const request = (
          payload as {
            request: {
              displayName: string;
              runtime: "hermes" | "openclaw";
              mode: string;
            };
          }
        ).request;
        const transactionId = `mock-native-${Date.now()}`;
        const intendedSlug = request.displayName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-");
        mockNativeProvisioningTransactions.unshift({
          schemaVersion: 1,
          transactionId,
          ownerPubkey: MOCK_IDENTITY_PUBKEY,
          runtime: request.runtime,
          mode: request.mode,
          intendedSlug,
          requestHash: "body-free",
          sourceHash: null,
          personaId: null,
          reservedResidentPubkey: null,
          nativeSemanticHash: null,
          status: "planned",
          errorCode: null,
          recoveryAction: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        return {
          schemaVersion: 1,
          transactionId,
          displayName: request.displayName,
          runtime: request.runtime,
          mode: request.mode,
          intendedSlug,
          sourceLabel: null,
          changes: [
            {
              subject:
                request.runtime === "hermes"
                  ? "Hermes profile"
                  : "OpenClaw agent",
              action: "Create",
              detail: "Create one isolated native identity.",
            },
            {
              subject: "Polyphonic resident",
              action: "Link",
              detail: "Link one stable resident identity.",
            },
          ],
          permissionDefaults:
            "Credentials and native authentication remain runtime-owned.",
          recoveryAction: "Remove only the incomplete new identity.",
        };
      }
      case "execute_native_agent_provisioning": {
        const input = (
          payload as {
            input: {
              transactionId: string;
              personaId: string;
              request: { runtime: "hermes" | "openclaw" };
            };
          }
        ).input;
        const transaction = mockNativeProvisioningTransactions.find(
          (entry) => entry.transactionId === input.transactionId,
        );
        if (!transaction) throw new Error("Mock native transaction not found.");
        if (transaction.status === "complete") {
          return {
            schemaVersion: 1,
            transactionId: input.transactionId,
            runtime: transaction.runtime,
            residentPubkey: transaction.reservedResidentPubkey,
            nativeSemanticHash: transaction.nativeSemanticHash,
            status: "complete",
            reused: true,
            needsAttention: false,
            recoveryAction: null,
            retainedWorkspace: false,
          };
        }
        transaction.personaId = input.personaId;
        transaction.nativeSemanticHash = `mock-${transaction.runtime}-${transaction.intendedSlug}`;
        transaction.updatedAt = new Date().toISOString();
        const injectedFailure =
          activeConfig?.mock?.createManagedAgentErrors?.shift();
        if (injectedFailure) {
          transaction.status = "needs_attention";
          transaction.errorCode = "RESIDENT_LINK_FAILED";
          transaction.recoveryAction =
            "Reconcile the existing native identity and resident link.";
          throw new Error(injectedFailure);
        }
        const created = await createMockNativeResident(
          transaction,
          activeConfig,
        );
        transaction.status = "complete";
        transaction.reservedResidentPubkey = created.resident.residentPubkey;
        transaction.updatedAt = new Date().toISOString();
        return {
          schemaVersion: 1,
          transactionId: input.transactionId,
          runtime: transaction.runtime,
          residentPubkey: transaction.reservedResidentPubkey,
          nativeSemanticHash: transaction.nativeSemanticHash,
          status: "complete",
          reused: created.reused,
          needsAttention: false,
          recoveryAction: null,
          retainedWorkspace: false,
        };
      }
      case "reconcile_native_agent_provisioning": {
        const transactionId = (payload as { input: { transactionId: string } })
          .input.transactionId;
        const transaction = mockNativeProvisioningTransactions.find(
          (entry) => entry.transactionId === transactionId,
        );
        if (!transaction) throw new Error("Mock native transaction not found.");
        let reused = true;
        if (!transaction.reservedResidentPubkey) {
          const created = await createMockNativeResident(
            transaction,
            activeConfig,
          );
          transaction.reservedResidentPubkey = created.resident.residentPubkey;
          reused = created.reused;
        }
        transaction.status = "complete";
        transaction.errorCode = null;
        transaction.recoveryAction = null;
        transaction.updatedAt = new Date().toISOString();
        return {
          schemaVersion: 1,
          transactionId,
          runtime: transaction.runtime,
          residentPubkey: transaction.reservedResidentPubkey,
          nativeSemanticHash: transaction.nativeSemanticHash,
          status: "complete",
          reused,
          needsAttention: false,
          recoveryAction: null,
          retainedWorkspace: false,
        };
      }
      case "rollback_native_agent_provisioning": {
        const transactionId = (payload as { input: { transactionId: string } })
          .input.transactionId;
        const transaction = mockNativeProvisioningTransactions.find(
          (entry) => entry.transactionId === transactionId,
        );
        if (!transaction) throw new Error("Mock native transaction not found.");
        transaction.status = "rolled_back";
        transaction.updatedAt = new Date().toISOString();
        return {
          schemaVersion: 1,
          transactionId,
          runtime: transaction.runtime,
          residentPubkey: transaction.reservedResidentPubkey,
          nativeSemanticHash: transaction.nativeSemanticHash,
          status: "rolled_back",
          reused: false,
          needsAttention: false,
          recoveryAction: null,
          retainedWorkspace: false,
        };
      }
      case "is_shared_identity":
        return false;
      case "get_agent_memory":
        return handleGetAgentMemory(
          (payload as Parameters<typeof handleGetAgentMemory>[0]) ?? {},
          activeConfig,
        );
      case "create_managed_agent":
        return handleCreateManagedAgent(
          payload as Parameters<typeof handleCreateManagedAgent>[0],
          activeConfig,
        );
      case "create_luca_resident":
        return handleCreateLucaResident(
          payload as Parameters<typeof handleCreateLucaResident>[0],
          activeConfig,
        );
      case "list_luca_residents":
        return handleListLucaResidents();
      case "start_managed_agent":
        return handleStartManagedAgent(
          payload as Parameters<typeof handleStartManagedAgent>[0],
          activeConfig,
        );
      case "stop_managed_agent":
        return handleStopManagedAgent(
          payload as Parameters<typeof handleStopManagedAgent>[0],
        );
      case "try_stop_managed_agent_for_auto_restart":
        return handleStopManagedAgent(
          payload as Parameters<typeof handleStopManagedAgent>[0],
        );
      case "cancel_managed_turn": {
        const input = payload as {
          conversationId: string;
          dispatchReceiptId: string | null;
          residentPubkey: string;
          sessionEpoch: number | null;
        };
        return {
          status: "already_terminal",
          dispatchReceiptId: input.dispatchReceiptId ?? "mock-dispatch-receipt",
          residentPubkey: input.residentPubkey,
          sessionEpoch: input.sessionEpoch ?? 0,
          controlEventId: null,
        };
      }
      case "luca_list_activity_traces":
        return structuredClone(activeConfig?.mock?.activityTraces ?? []);
      case "list_managed_conversation_operational_status":
        return activeConfig?.mock?.managedOperationalStatuses ?? [];
      // The browser preview never opens a socket: a spec says how the check
      // answers, and "unknown" (which changes nothing) is the default. As in
      // the app, only a Claude-family resident's address is ever known.
      case "probe_model_reachability": {
        const residentPubkey = String(
          (payload as { residentPubkey?: unknown } | undefined)
            ?.residentPubkey ?? "",
        ).toLowerCase();
        const agent = mockManagedAgents.find(
          (candidate) => candidate.pubkey.toLowerCase() === residentPubkey,
        );
        if (
          !agent ||
          agent.native_runtime_binding ||
          mockRuntimeFamily(agent.agent_command) !== "claude_code"
        ) {
          return { status: "unknown", provider: null };
        }
        const answer =
          mockModelReachabilityByResident.get(residentPubkey) ??
          mockModelReachability;
        if (answer.mode === "hang") return new Promise(() => {});
        if (answer.mode === "throw")
          throw new Error("Model reachability check failed.");
        return {
          status: answer.mode,
          provider:
            answer.mode === "unknown" || !answer.named ? null : "Claude",
        };
      }
      case "list_pending_managed_permissions":
        return activeConfig?.mock?.managedPermissions ?? [];
      // Authoritative snapshots: empty for ordinary mock conversations, the
      // seeded lists for a spec that names them (WP-14). Specs that seed
      // tasks/questions their own way intercept these commands before
      // delegating to this fallback; no result or control is fabricated.
      case "list_pending_managed_inputs":
        return mockManagedInputs.map((seed) => ({
          pendingId: seed.pendingId,
          ...(seed.askedAtMs === undefined
            ? {}
            : { askedAtMs: seed.askedAtMs }),
          request: {
            ...seed.request,
            conversation_id:
              seed.request.conversation_id ??
              mockRoomId({ channelName: seed.channelName }),
          },
        }));
      case "list_runtime_tasks": {
        const room = (payload as { conversationId?: string } | null)
          ?.conversationId;
        return mockRuntimeTasks
          .map(mockRuntimeTaskProjection)
          .filter((task) => task.conversationId === room)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      }
      case "list_all_runtime_tasks":
        return mockRuntimeTasks
          .map(mockRuntimeTaskProjection)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      case "list_runtime_task_proposals": {
        const room = (payload as { conversationId?: string } | null)
          ?.conversationId;
        return mockRuntimeTaskProposals
          .map(mockRuntimeTaskProposal)
          .filter((proposal) => proposal.conversationId === room)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      }
      case "list_all_runtime_task_proposals":
        return mockRuntimeTaskProposals
          .map(mockRuntimeTaskProposal)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      case "respond_runtime_task_proposal": {
        const input = (payload as { input?: { proposalId?: string } } | null)
          ?.input;
        const seed = mockRuntimeTaskProposals.find(
          (candidate) => candidate.proposalId === input?.proposalId,
        );
        if (!seed)
          throw new Error("This runtime task proposal is no longer open.");
        mockRuntimeTaskProposals = mockRuntimeTaskProposals.filter(
          (candidate) => candidate !== seed,
        );
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
          "luca://runtime-task-proposal-resolved",
          { proposalId: seed.proposalId, conversationId: mockRoomId(seed) },
        );
        // As the native host does once the open session is found: the
        // hand-off is saved as sending and announced before delivery waits.
        if (
          seed.operation === "send_message" &&
          (payload as { input?: { approved?: boolean } } | null)?.input
            ?.approved !== false
        ) {
          const now = new Date().toISOString();
          const task: MockRuntimeTaskSeed = {
            taskId: seed.handoffTaskId ?? `handoff:${seed.proposalId}`,
            conversationId: mockRoomId(seed),
            residentPubkey: seed.residentPubkey,
            runtimeFamily: seed.runtimeFamily,
            summary: seed.summary,
            state: "queued",
            startedAt: now,
            updatedAt: now,
            workingFolder: seed.targetWorkingFolder ?? undefined,
            operation: "send_message",
            controlOwner: "native_app",
            targetLabel: seed.targetLabel ?? null,
            providerSessionId: seed.providerSessionId ?? null,
          };
          mockRuntimeTasks = [task, ...mockRuntimeTasks];
          window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
            "luca://runtime-task",
            mockRuntimeTaskProjection(task),
          );
        }
        return null;
      }
      case "open_runtime_task_native_session":
        window.__BUZZ_E2E_OPENED_RUNTIME_TASKS__?.push(
          (payload as { taskId?: string } | null)?.taskId ?? "",
        );
        return null;
      case "list_project_proposals":
        return mockProjectProposals
          .map((seed) =>
            mockProjectProposal(
              seed,
              identity?.pubkey ?? getMockMemberPubkey(activeConfig),
            ),
          )
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      case "authorize_project_proposal": {
        const requestId = (payload as { requestId?: string } | null)?.requestId;
        if (!mockProjectProposals.some((seed) => seed.requestId === requestId))
          throw new Error("This project request is no longer waiting.");
        return null;
      }
      case "finish_project_proposal": {
        const input = payload as {
          requestId?: string;
          answer?: unknown;
        } | null;
        const finishError =
          activeConfig?.mock?.finishProjectProposalErrors?.shift();
        if (finishError) throw new Error(finishError);
        const seed = mockProjectProposals.find(
          (candidate) => candidate.requestId === input?.requestId,
        );
        if (!seed) return false;
        mockProjectProposals = mockProjectProposals.filter(
          (candidate) => candidate !== seed,
        );
        window.__BUZZ_E2E_PROJECT_ANSWERS__?.push({
          requestId: seed.requestId,
          answer: input?.answer ?? null,
        });
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
          "luca://project-proposal-resolved",
          { requestId: seed.requestId, conversationId: mockRoomId(seed) },
        );
        return true;
      }
      // The proposal card's folder lookups: nothing resolved, nothing picked.
      case "resolve_runtime_task_project_folder":
      case "pick_runtime_task_folder":
        return null;
      case "resolve_managed_input": {
        const pendingId = (payload as { pendingId?: string } | null)?.pendingId;
        mockManagedInputs = mockManagedInputs.filter(
          (candidate) => candidate.pendingId !== pendingId,
        );
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-input-resolved", {
          pendingId,
        });
        return null;
      }
      case "resolve_managed_permission": {
        const input = payload as {
          pendingId: string;
          optionId: string | null;
          tense?: string | null;
        };
        const pending = activeConfig?.mock?.managedPermissions?.find(
          (candidate) => candidate.pendingId === input.pendingId,
        );
        const selected = pending?.request.options.find(
          (option) => option.option_id === input.optionId,
        );
        // A V1 card answers in a tense and the desktop picks the option; the
        // older capability card still names the option it advertised.
        const outcome = input.tense
          ? input.tense === "deny"
            ? "rejected"
            : "approved"
          : selected?.kind.startsWith("reject")
            ? "rejected"
            : selected
              ? "approved"
              : "cancelled";
        if (activeConfig?.mock?.managedPermissions) {
          activeConfig.mock.managedPermissions =
            activeConfig.mock.managedPermissions.filter(
              (candidate) => candidate.pendingId !== input.pendingId,
            );
        }
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-permission-resolved", {
          pendingId: input.pendingId,
          outcome,
        });
        return undefined;
      }
      case "set_agent_managed_profiles":
        return undefined;
      case "set_managed_agent_auto_restart":
        return handleSetManagedAgentAutoRestart(
          payload as Parameters<typeof handleSetManagedAgentAutoRestart>[0],
        );
      case "set_managed_agent_start_on_app_launch":
        return handleSetManagedAgentStartOnAppLaunch(
          payload as Parameters<
            typeof handleSetManagedAgentStartOnAppLaunch
          >[0],
        );
      case "delete_managed_agent":
        return handleDeleteManagedAgent(
          payload as Parameters<typeof handleDeleteManagedAgent>[0],
        );
      case "get_managed_agent_log":
        return handleGetManagedAgentLog(
          payload as Parameters<typeof handleGetManagedAgentLog>[0],
        );
      case "get_agent_models":
        return {
          agentName: "mock-agent",
          agentVersion: "0.0.0",
          models: [],
          agentDefaultModel: null,
          selectedModel: null,
          supportsSwitching: false,
        };
      case "discover_agent_models": {
        const input = (
          payload as {
            input?: { agentCommand?: string; provider?: string };
          } | null
        )?.input;
        const agentCommand = input?.agentCommand?.trim() ?? "";
        const provider = input?.provider?.trim() ?? "";
        const openAiModels = [
          { id: "gpt-5.5", name: "GPT-5.5", description: null },
          { id: "gpt-5.4", name: "GPT-5.4", description: null },
          { id: "gpt-5.4-mini", name: "GPT-5.4 mini", description: null },
          { id: "gpt-5.4-nano", name: "GPT-5.4 nano", description: null },
        ];
        const anthropicModels = [
          {
            id: "goose-claude-4-6-opus",
            name: "Claude Opus 4.6",
            description: null,
          },
          {
            id: "goose-claude-4-6-sonnet",
            name: "Claude Sonnet 4.6",
            description: null,
          },
        ];
        const claudeRuntimeModels = [
          {
            id: "claude-sonnet-4-20250514",
            name: "Claude Sonnet 4",
            description: null,
          },
          {
            id: "claude-opus-4-20250514",
            name: "Claude Opus 4",
            description: null,
          },
        ];
        const codexRuntimeModels = [
          { id: "gpt-5.5", name: "GPT-5.5", description: null },
          { id: "gpt-5.5[low]", name: "GPT-5.5 (low)", description: null },
          {
            id: "gpt-5.5[medium]",
            name: "GPT-5.5 (medium)",
            description: null,
          },
          { id: "gpt-5.5[high]", name: "GPT-5.5 (high)", description: null },
        ];
        if (provider === "relay-mesh") {
          if (!mockMeshState.admitted) {
            throw new Error(mockMeshState.denyReason);
          }
          if (mockMeshState.models.length === 0) {
            throw new Error(
              "no Buzz shared compute serving members are available",
            );
          }
        }
        const models =
          provider === "relay-mesh"
            ? mockMeshState.models.map((model) => ({
                id: model.id,
                name: model.name,
                description: null,
              }))
            : provider === "openai"
              ? openAiModels
              : provider === "anthropic"
                ? anthropicModels
                : agentCommand.includes("claude")
                  ? claudeRuntimeModels
                  : agentCommand.includes("codex")
                    ? codexRuntimeModels
                    : [...anthropicModels, ...openAiModels];
        return {
          agentName: "mock-agent",
          agentVersion: "0.0.0",
          models,
          agentDefaultModel: agentCommand.includes("codex")
            ? "gpt-5.5[high]"
            : null,
          selectedModel: null,
          supportsSwitching: true,
        };
      }
      case "get_agent_config_surface": {
        const configArgs = payload as { pubkey: string };
        return buildMockConfigSurface(configArgs.pubkey);
      }
      case "get_runtime_file_config": {
        // No harness config file in the E2E environment — return null so
        // dialogs fall back to normal required-field evaluation.
        return null;
      }
      case "get_global_agent_config": {
        // Return the mutable persisted mock value, seeded from the test config.
        return (
          mockGlobalAgentConfig ?? {
            env_vars: {},
            provider: null,
            model: null,
            preferred_runtime: null,
          }
        );
      }
      case "set_global_agent_config": {
        // Echo back the submitted config as the saved value (mirrors the
        // backend's strip-on-write pass in tests where all values are already
        // non-empty). The invoke payload wraps it as { config }.
        const savedConfig = (
          payload as {
            config: {
              env_vars: Record<string, string>;
              provider: string | null;
              model: string | null;
              preferred_runtime: string | null;
            };
          }
        ).config;
        // Optional configurable delay so specs can hold a save in flight and
        // interleave edits (mid-save race + autosave-coalescing coverage).
        // Two aliases: onboarding specs use setGlobalAgentConfigDelayMs,
        // settings-card specs use globalConfigSaveDelayMs.
        const saveDelayMs =
          config?.mock?.globalConfigSaveDelayMs ??
          activeConfig?.mock?.setGlobalAgentConfigDelayMs ??
          0;
        if (saveDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, saveDelayMs));
        }
        mockGlobalAgentConfig = savedConfig;
        // In the E2E environment there are no running agents to restart, so
        // the counts default to 0 unless a spec drives them explicitly.
        return {
          config: savedConfig,
          restarted_count: config?.mock?.globalConfigRestartedCount ?? 0,
          failed_restart_count:
            config?.mock?.globalConfigFailedRestartCount ?? 0,
        };
      }
      case "get_baked_build_env": {
        const bakedEnvDelayMs = config?.mock?.bakedBuildEnvDelayMs ?? 0;
        if (bakedEnvDelayMs > 0) {
          await new Promise((resolve) =>
            window.setTimeout(resolve, bakedEnvDelayMs),
          );
        }
        return config?.mock?.bakedBuildEnv ?? [];
      }
      case "get_baked_build_env_keys":
        return (config?.mock?.bakedBuildEnv ?? []).map((entry) => entry.key);
      case "update_managed_agent":
        return handleUpdateManagedAgent(
          payload as Parameters<typeof handleUpdateManagedAgent>[0],
        );
      case "create_channel":
        return handleCreateChannel(
          payload as Parameters<typeof handleCreateChannel>[0],
          activeConfig,
        );
      case "ensure_starter_channels":
        return handleEnsureStarterChannels(activeConfig);
      case "open_dm":
        return handleOpenDm(
          payload as Parameters<typeof handleOpenDm>[0],
          activeConfig,
        );
      case "hide_dm":
        return handleHideDm(
          payload as Parameters<typeof handleHideDm>[0],
          activeConfig,
        );
      case "get_channel_details":
        return handleGetChannelDetails(
          payload as Parameters<typeof handleGetChannelDetails>[0],
          activeConfig,
        );
      case "get_channel_members":
        return handleGetChannelMembers(
          payload as Parameters<typeof handleGetChannelMembers>[0],
          activeConfig,
        );
      case "update_channel":
        return handleUpdateChannel(
          (payload as { input: Parameters<typeof handleUpdateChannel>[0] })
            .input,
          activeConfig,
        );
      case "set_channel_topic":
        return handleSetChannelTopic(
          payload as Parameters<typeof handleSetChannelTopic>[0],
          activeConfig,
        );
      case "set_channel_purpose":
        return handleSetChannelPurpose(
          payload as Parameters<typeof handleSetChannelPurpose>[0],
          activeConfig,
        );
      case "archive_channel":
        return handleArchiveChannel(
          payload as Parameters<typeof handleArchiveChannel>[0],
          activeConfig,
        );
      case "unarchive_channel":
        return handleUnarchiveChannel(
          payload as Parameters<typeof handleUnarchiveChannel>[0],
          activeConfig,
        );
      case "delete_channel":
        return handleDeleteChannel(
          payload as Parameters<typeof handleDeleteChannel>[0],
          activeConfig,
        );
      case "add_channel_members":
        return handleAddChannelMembers(
          payload as Parameters<typeof handleAddChannelMembers>[0],
          activeConfig,
        );
      case "remove_channel_member":
        return handleRemoveChannelMember(
          payload as Parameters<typeof handleRemoveChannelMember>[0],
          activeConfig,
        );
      case "end_resident_visit":
        return null;
      case "join_channel":
        return handleJoinChannel(
          payload as Parameters<typeof handleJoinChannel>[0],
          activeConfig,
        );
      case "leave_channel":
        return handleLeaveChannel(
          payload as Parameters<typeof handleLeaveChannel>[0],
          activeConfig,
        );
      case "search_messages":
        return handleSearchMessages(
          payload as Parameters<typeof handleSearchMessages>[0],
          activeConfig,
        );
      case "get_forum_posts":
        return handleGetForumPosts(
          payload as Parameters<typeof handleGetForumPosts>[0],
        );
      case "get_forum_thread":
        return handleGetForumThread(
          payload as Parameters<typeof handleGetForumThread>[0],
        );
      case "get_thread_replies":
        return handleGetThreadReplies(
          payload as Parameters<typeof handleGetThreadReplies>[0],
          activeConfig,
        );
      case "get_channel_messages_before":
        return handleGetChannelMessagesBefore(
          payload as Parameters<typeof handleGetChannelMessagesBefore>[0],
          activeConfig,
        );
      case "get_channel_window":
        return handleGetChannelWindow(
          payload as Parameters<typeof handleGetChannelWindow>[0],
          activeConfig,
        );
      case "send_channel_message":
        return handleSendChannelMessage(
          payload as Parameters<typeof handleSendChannelMessage>[0],
          activeConfig,
        );
      case "has_managed_agent_channel_message_marker": {
        const args = payload as {
          channelId: string;
          marker: string;
          agentPubkey?: string | null;
          markerScope?: "agent" | "channel" | null;
        };
        return getMockMessageStore(args.channelId).some(
          (event) =>
            (args.markerScope === "channel" ||
              event.pubkey === args.agentPubkey) &&
            event.tags.some(
              (tag) => tag[0] === "client" && tag[1] === args.marker,
            ),
        );
      }
      case "begin_luca_first_meeting": {
        // A deterministic runtime reply fixture, never production dialogue.
        const { channelId } = payload as { channelId: string };
        const luca = mockManagedAgents.find(
          (item) => item.persona_id === "builtin:fizz",
        );
        if (!luca) throw new Error("Luca is not ready yet");
        const history = getMockMessageStore(channelId);
        const marker = "polyphonic-onboarding.first-meeting.v1";
        const existing = history.find((event) =>
          event.tags.some((tag) => tag[0] === "client" && tag[1] === marker),
        );
        if (existing)
          return { status: "already_started", triggerEventId: existing.id };
        if (history.some((event) => event.kind === 9))
          return { status: "existing_conversation", triggerEventId: null };
        const owner = getMockMemberPubkey(activeConfig);
        const trigger = createMockEvent(
          9,
          "Meet Luca",
          [
            ["h", channelId],
            ["p", luca.pubkey],
            ["client", marker],
          ],
          owner,
          Math.floor(Date.now() / 1000) - 1,
        );
        recordMockMessage(channelId, trigger);
        emitMockLiveEvent(channelId, trigger);
        const reply = createMockEvent(
          9,
          '[Hello, I’m Luca.](color:amber?motion=breathe) What would you like us to make possible together?\n\n```polyphonic-choices\n{"options":["Shape an idea","Help with a project"]}\n```',
          [
            ["h", channelId],
            ["p", owner],
            ["e", trigger.id, "", "reply"],
            ["broadcast", "1"],
          ],
          luca.pubkey,
          Math.floor(Date.now() / 1000),
        );
        recordMockMessage(channelId, reply);
        emitMockLiveEvent(channelId, reply);
        return { status: "started", triggerEventId: trigger.id };
      }
      case "send_managed_agent_channel_message":
        return handleSendManagedAgentChannelMessage(
          payload as Parameters<typeof handleSendManagedAgentChannelMessage>[0],
          activeConfig,
        );
      case "delete_message":
        handleDeleteMessage(
          payload as Parameters<typeof handleDeleteMessage>[0],
        );
        return null;
      case "edit_message":
        return handleEditMessage(
          payload as Parameters<typeof handleEditMessage>[0],
          activeConfig,
        );
      case "add_reaction":
        return handleAddReaction(
          payload as Parameters<typeof handleAddReaction>[0],
          activeConfig,
        );
      case "remove_reaction":
        return handleRemoveReaction(
          payload as Parameters<typeof handleRemoveReaction>[0],
          activeConfig,
        );
      case "get_media_proxy_port":
        return MOCK_MEDIA_PROXY_PORT;
      case "pick_and_upload_media":
        if (activeConfig?.mock?.uploadError) {
          throw new Error(activeConfig.mock.uploadError);
        }
        return await resolveMockUploadDescriptors(activeConfig);
      case "pick_and_upload_image":
        return (await resolveMockUploadDescriptors(activeConfig))[0] ?? null;
      case "upload_media_bytes":
        if (activeConfig?.mock?.uploadError) {
          throw new Error(activeConfig.mock.uploadError);
        }
        return (await resolveMockUploadDescriptors(activeConfig))[0];
      case "fetch_media_bytes": {
        // The real command fetches relay media through Rust reqwest and
        // replies with raw bytes (`tauri::ipc::Response` → ArrayBuffer). In
        // E2E the browser fetch suffices — specs serve the URL via page.route.
        const response = await fetch((payload as { url: string }).url);
        if (!response.ok) throw new Error(`fetch failed: ${response.status}`);
        return await response.arrayBuffer();
      }
      case "fetch_snapshot_bytes": {
        // The real command fetches + validates a snapshot attachment in memory
        // (size cap, SHA-256, decode). In E2E the bridge returns a minimal
        // valid .agent.json payload so the import flow can proceed without a
        // real relay. A non-null snapshotFetchError config forces a rejection.
        const err = activeConfig?.mock?.snapshotFetchError;
        if (err) throw new Error(err);
        const jsonBytes = Array.from(
          new TextEncoder().encode(
            JSON.stringify({
              format: "buzz-agent-snapshot",
              version: 1,
              definition: { system_prompt: "E2E imported agent prompt." },
              profile: { display_name: "Imported Agent" },
              memory: { level: "none", entries: [] },
            }),
          ),
        );
        // Return as ArrayBuffer to mirror the real Tauri ipc::Response.
        const buf = new ArrayBuffer(jsonBytes.length);
        new Uint8Array(buf).set(jsonBytes);
        return buf;
      }
      case "download_image":
      case "save_png_data_url":
      case "download_file":
        // The save dialog can't run headlessly; report a successful save so the
        // FileCard / image-menu click handlers resolve. Specs assert the
        // command was invoked via `__BUZZ_E2E_COMMANDS__`, not the dialog.
        return true;
      case "copy_image_to_clipboard":
        return;
      case "copy_text_to_clipboard":
        await navigator.clipboard.writeText((payload as { text: string }).text);
        return;
      case "get_event":
        return handleGetEvent(
          payload as Parameters<typeof handleGetEvent>[0],
          activeConfig,
        );
      case "sign_event":
        window.__BUZZ_E2E_SIGNED_EVENTS__?.push({
          content: (payload as { content: string }).content,
          createdAt: (payload as { createdAt?: number }).createdAt,
          kind: (payload as { kind: number }).kind,
          tags: (payload as { tags: string[][] }).tags,
        });
        if (identity) {
          return JSON.stringify(
            await signWithIdentity(identity, {
              kind: (payload as { kind: number }).kind,
              content: (payload as { content: string }).content,
              createdAt: (payload as { createdAt?: number }).createdAt,
              tags: (payload as { tags: string[][] }).tags,
            }),
          );
        }

        return JSON.stringify(
          createMockEvent(
            (payload as { kind: number }).kind,
            (payload as { content: string }).content,
            (payload as { tags: string[][] }).tags,
            DEFAULT_MOCK_IDENTITY.pubkey,
            (payload as { createdAt?: number }).createdAt,
          ),
        );
      case "nip44_encrypt_to_self":
        return (payload as { plaintext: string }).plaintext;
      case "nip44_decrypt_from_self":
        return (payload as { ciphertext: string }).ciphertext;
      case "create_auth_event":
        if (identity) {
          return JSON.stringify(
            await signWithIdentity(identity, {
              kind: 22242,
              content: "",
              tags: [
                ["relay", (payload as { relayUrl: string }).relayUrl],
                ["challenge", (payload as { challenge: string }).challenge],
              ],
            }),
          );
        }

        return JSON.stringify(
          createMockEvent(22242, "", [
            ["relay", (payload as { relayUrl: string }).relayUrl],
            ["challenge", (payload as { challenge: string }).challenge],
          ]),
        );
      case "plugin:websocket|connect":
        if (isRelayMode(activeConfig)) {
          return connectRealSocket(
            payload as Parameters<typeof connectRealSocket>[0],
          );
        }

        return connectMockSocket(
          payload as Parameters<typeof connectMockSocket>[0],
        );
      case "plugin:websocket|disconnect": {
        const { id } = payload as { id: number };
        if (isRelayMode(activeConfig)) {
          realSockets.get(id)?.close();
          realSockets.delete(id);
        } else {
          const socket = mockSockets.get(id);
          mockSockets.delete(id);
          if (socket) sendWsClose(socket.handler);
        }
        return null;
      }
      case "plugin:websocket|disconnect_all":
        for (const socket of realSockets.values()) socket.close();
        realSockets.clear();
        for (const socket of mockSockets.values()) sendWsClose(socket.handler);
        mockSockets.clear();
        mockWebsocketSendMutexWedged = false;
        return null;
      case "plugin:websocket|send":
        if (isRelayMode(activeConfig)) {
          return sendToRealSocket(
            payload as Parameters<typeof sendToRealSocket>[0],
          );
        }

        return sendToMockSocket(
          payload as Parameters<typeof sendToMockSocket>[0],
        );
      case "plugin:opener|open_url":
        if (activeConfig?.mock?.openerError) {
          throw new Error(activeConfig.mock.openerError);
        }
        openedExternalUrls.push(String((payload as { url: string | URL }).url));
        return null;
      case "get_e2e_opened_external_urls":
        return [...openedExternalUrls];
      case "clear_e2e_opened_external_urls":
        openedExternalUrls.length = 0;
        return null;
      case "open_channel_popout": {
        // The real command builds a native window. Here it only records the
        // request and answers with the label Rust would have minted, so the
        // header affordance can be asserted end-to-end.
        const args = payload as { channelId: string; title?: string };
        popoutWindowRequests.push({
          channelId: args.channelId,
          title: args.title ?? "",
        });
        return `popout-${args.channelId}`;
      }
      case "get_e2e_popout_window_requests":
        return popoutWindowRequests.map((request) => ({ ...request }));
      case "clear_e2e_popout_window_requests":
        popoutWindowRequests.length = 0;
        return null;
      case "plugin:window|show":
      case "plugin:window|unminimize":
      case "plugin:window|set_focus":
      case "plugin:window|set_badge_count":
      case "plugin:window|set_badge_label":
      case "plugin:window|set_always_on_top":
      case "plugin:window|start_dragging":
      case "plugin:window|minimize":
      // The pop-out bar draws its own close; there is no window server here,
      // so record the request and let the page carry on.
      case "plugin:window|close":
      case "title_bar_double_click":
        return null;
      // No window server here, so these do nothing — but WHAT was asked for
      // is the assertion: the becoming lands the application at a standard
      // size on the monitor's middle, and specs read that off the command log.
      // The same goes for the first run's own window: a spec that forces
      // `isTauri` walks the card exactly as the desktop does.
      case "set_window_vibrancy":
      case "set_main_window_traffic_lights_hidden":
      case "set_traffic_lights_inset":
      case "plugin:window|set_theme":
      case "center_window_on_its_monitor":
      case "plugin:window|set_size":
      case "plugin:window|set_position":
      case "plugin:window|center":
      case "plugin:window|maximize":
      case "plugin:window|unmaximize":
        return null;
      case "plugin:window|is_maximized":
        return false;
      case "plugin:window|scale_factor":
        return 1;
      case "plugin:window|set_title":
        // No window server here; the pop-out's title effect is still exercised.
        return null;
      case "plugin:window|title":
        // No native window titles in the harness; the pop-out bar falls back
        // to the channel's own name, which is the path a browser context takes.
        return "";
      case "plugin:updater|check":
        return handleUpdaterCheck(activeConfig);
      case "plugin:updater|download":
        return handleUpdaterDownload(payload, activeConfig);
      case "plugin:updater|install":
        return handleUpdaterInstall();
      case "is_auto_update_supported":
        // Default true so all existing tests continue to use the auto-update
        // path. Set mock.autoUpdateSupported: false to simulate a .deb install.
        return activeConfig?.mock?.autoUpdateSupported !== false;
      case "relay_reconnect_hook":
        return null;
      case "relay_reconnect_hook_configured":
        return false;
      case "plugin:resources|close":
        return null;
      case "plugin:process|restart":
        return handleRestart(activeConfig);
      case "get_channel_workflows":
        return handleGetChannelWorkflows(
          payload as Parameters<typeof handleGetChannelWorkflows>[0],
        );
      case "get_channels_workflows":
        return handleGetChannelsWorkflows(
          payload as Parameters<typeof handleGetChannelsWorkflows>[0],
        );
      case "get_workflow":
        return handleGetWorkflow(
          payload as Parameters<typeof handleGetWorkflow>[0],
        );
      case "create_workflow":
        return handleCreateWorkflow(
          payload as Parameters<typeof handleCreateWorkflow>[0],
        );
      case "update_workflow":
        return handleUpdateWorkflow(
          payload as Parameters<typeof handleUpdateWorkflow>[0],
        );
      case "delete_workflow":
        return handleDeleteWorkflow(
          payload as Parameters<typeof handleDeleteWorkflow>[0],
        );
      case "trigger_workflow":
        return handleTriggerWorkflow(
          payload as Parameters<typeof handleTriggerWorkflow>[0],
        );
      case "get_workflow_runs":
        return handleGetWorkflowRuns(
          payload as Parameters<typeof handleGetWorkflowRuns>[0],
        );
      case "get_run_approvals":
        return handleGetRunApprovals(
          payload as Parameters<typeof handleGetRunApprovals>[0],
        );
      case "plugin:webview|set_webview_zoom":
        window.__BUZZ_E2E_WEBVIEW_ZOOM__ = (payload as { value: number }).value;
        return;
      case "plugin:event|listen":
        // Tauri event system (pairing, huddle) — no-op in e2e, return unlisten fn ID
        return Math.floor(Math.random() * 1_000_000);
      // ── Exchange objects ────────────────────────────────────────────────
      // Both commands land in `__BUZZ_E2E_COMMAND_LOG__` through the generic
      // logger at the top of this handler, so specs can assert the exact call.
      case "get_exchange": {
        const exchange = findMockExchange(
          (payload as { exchangeId?: unknown } | null)?.exchangeId,
        );
        return exchange ? mockExchangeSnapshot(exchange) : null;
      }
      case "resolve_exchange": {
        const args = (payload ?? {}) as {
          exchangeId?: unknown;
          action?: unknown;
        };
        const exchange = findMockExchange(args.exchangeId);
        if (!exchange) {
          throw new Error("that exchange is not one of ours");
        }
        if (args.action === "stop") {
          exchange.record = { ...exchange.record, state: "closed" };
        } else if (args.action === "go") {
          if (exchange.record.bucket >= EXCHANGE_BUCKET_CEILING) {
            throw new Error("at the ceiling");
          }
          exchange.record = {
            ...exchange.record,
            bucket: Math.min(
              exchange.record.bucket + EXCHANGE_GO_INCREMENT,
              EXCHANGE_BUCKET_CEILING,
            ),
            deadline: Math.floor(Date.now() / 1000) + EXCHANGE_TTL_SECONDS,
          };
        } else {
          throw new Error(`unknown exchange action: ${String(args.action)}`);
        }
        // A decision always settles the phase from the record from here on.
        exchange.forcedPhase = null;
        const snapshot = mockExchangeSnapshot(exchange);
        // Mirror the real command: emit the re-signed head to live REQs, then
        // hand the settled snapshot to the strip through the Tauri event.
        emitMockGlobalEvent(mockExchangeHeadEvent(exchange));
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("exchange-updated", {
          exchangeId: exchange.record.exchange_id,
          record: snapshot.record,
          spent: snapshot.spent,
          phase: snapshot.phase,
        });
        return snapshot;
      }
      // ── NIP-IA identity archival ────────────────────────────────────────
      // These mocks drive the archive-button gate matrix in
      // tests/e2e/identity-archive.spec.ts. Defaults keep the button hidden
      // for non-self viewees so the negative case is the unsurprising one.
      case "resolve_oa_owner": {
        const isMe = activeConfig?.mock?.oaOwnerIsMe ?? false;
        const owner = isMe
          ? (identity?.pubkey ?? DEFAULT_MOCK_IDENTITY.pubkey)
          : "ff".repeat(32);
        return { owner, is_me: isMe };
      }
      case "list_archived_identities": {
        const archived = activeConfig?.mock?.archivedIdentities ?? [];
        return { archived };
      }
      case "get_relay_self":
        if ((activeConfig?.mock?.relaySelfDelayMs ?? 0) > 0) {
          await new Promise((resolve) =>
            window.setTimeout(
              resolve,
              activeConfig?.mock?.relaySelfDelayMs ?? 0,
            ),
          );
        }
        return activeConfig?.mock?.relaySelf ?? null;
      case "archive_identity":
      case "unarchive_identity":
        // The spec only verifies UI state, not the submitted request shape;
        // returning null mirrors the Rust submit_event success path.
        return null;
      case "set_canvas":
        return { ok: true, event_id: mockEventId() };
      case "get_canvas": {
        const canvasReadError = activeConfig?.mock?.canvasReadError;
        if (canvasReadError) {
          throw new Error(canvasReadError);
        }
        // Return the no-canvas success shape — content null means no canvas set.
        return { content: null, updated_at: null, author: null };
      }
      // ── Local-save archive ──────────────────────────────────────────────
      // These stubs drive the LocalArchiveSettingsCard in screenshot / UI tests
      // without requiring a real SQLite backend. `mockSaveSubscriptions` is a
      // mutable clone of `activeConfig.mock.saveSubscriptions` (reset on
      // install); create/merge/delete/remove mutate it with the same
      // union / delete-row-when-empty semantics as the real Rust commands
      // (see `archive/store.rs::merge_owner_p_kinds` / `remove_owner_p_kind`)
      // so specs can drive fresh-internal-repair and toggle ON/OFF flows.
      case "list_save_subscriptions": {
        const win = window as unknown as Record<string, unknown>;
        if (!win.__BUZZ_E2E_IPC_COUNTERS__) {
          win.__BUZZ_E2E_IPC_COUNTERS__ = {};
        }
        const ipcCounters = win.__BUZZ_E2E_IPC_COUNTERS__ as Record<
          string,
          number
        >;
        ipcCounters.list_save_subscriptions =
          (ipcCounters.list_save_subscriptions ?? 0) + 1;
        const ident = activeConfig?.identity ?? DEFAULT_MOCK_IDENTITY;
        return mockSaveSubscriptions.map((s) => ({
          identity_pubkey: ident.pubkey,
          relay_url: DEFAULT_RELAY_WS_URL,
          scope_type: s.scope_type,
          scope_value: s.scope_value,
          kinds: s.kinds,
          created_at: Math.floor(Date.now() / 1000),
        }));
      }
      case "create_save_subscription": {
        const req = payload as {
          scopeType: string;
          scopeValue: string;
          kinds: number[];
        };
        const kindsJson = JSON.stringify(req.kinds);
        const existing = mockSaveSubscriptions.find(
          (s) =>
            s.scope_type === req.scopeType && s.scope_value === req.scopeValue,
        );
        if (existing) {
          existing.kinds = kindsJson;
        } else {
          mockSaveSubscriptions.push({
            scope_type: req.scopeType,
            scope_value: req.scopeValue,
            kinds: kindsJson,
          });
        }
        return null;
      }
      case "delete_save_subscription": {
        const req = payload as { scopeType: string; scopeValue: string };
        const before = mockSaveSubscriptions.length;
        mockSaveSubscriptions = mockSaveSubscriptions.filter(
          (s) =>
            !(
              s.scope_type === req.scopeType && s.scope_value === req.scopeValue
            ),
        );
        return mockSaveSubscriptions.length < before;
      }
      case "archive_events":
        // Returns the ArchiveBatchResult shape the UI expects.
        return { persisted: 0, dropped: 0 };
      case "observer_archive_default_enabled": {
        const delayMs =
          activeConfig?.mock?.observerArchiveDefaultEnabledDelayMs;
        if (delayMs && delayMs > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        }
        const error = activeConfig?.mock?.observerArchiveDefaultEnabledError;
        if (error) {
          throw new Error(error);
        }
        return activeConfig?.mock?.observerArchiveDefaultEnabled ?? false;
      }
      case "agent_metric_archive_default_enabled":
        return activeConfig?.mock?.agentMetricArchiveDefaultEnabled ?? false;
      case "set_prevent_sleep_active":
        return null;
      case "plugin:window|is_fullscreen":
        return false;
      case "merge_save_subscription_kinds": {
        // Mirrors `merge_owner_p_kinds`: union `kind` into the owner_p row's
        // kinds, creating the row if it doesn't exist yet.
        const { kind } = payload as { kind: number };
        const ident = activeConfig?.identity ?? DEFAULT_MOCK_IDENTITY;
        const row = mockSaveSubscriptions.find(
          (s) => s.scope_type === "owner_p" && s.scope_value === ident.pubkey,
        );
        if (row) {
          const kinds: number[] = JSON.parse(row.kinds);
          if (!kinds.includes(kind)) {
            row.kinds = JSON.stringify([...kinds, kind]);
          }
        } else {
          mockSaveSubscriptions.push({
            scope_type: "owner_p",
            scope_value: ident.pubkey,
            kinds: JSON.stringify([kind]),
          });
        }
        return null;
      }
      case "remove_save_subscription_kind": {
        // Mirrors `remove_owner_p_kind`: remove `kind` from the owner_p row's
        // kinds, deleting the row entirely once its kinds list is empty.
        const { kind } = payload as { kind: number };
        const ident = activeConfig?.identity ?? DEFAULT_MOCK_IDENTITY;
        const row = mockSaveSubscriptions.find(
          (s) => s.scope_type === "owner_p" && s.scope_value === ident.pubkey,
        );
        if (row) {
          const kinds: number[] = JSON.parse(row.kinds).filter(
            (k: number) => k !== kind,
          );
          if (kinds.length === 0) {
            mockSaveSubscriptions = mockSaveSubscriptions.filter(
              (s) => s !== row,
            );
          } else {
            row.kinds = JSON.stringify(kinds);
          }
        }
        return null;
      }
      default:
        throw new Error(`Unsupported mocked Tauri command: ${command}`);
    }
  };
  window.__BUZZ_E2E_INVOKE_MOCK_COMMAND__ = (command, payload) =>
    handleMockCommand(command, payload ?? null);
  mockIPC(handleMockCommand, { shouldMockEvents: true });

  // Wire up __TAURI_INTERNALS__.listen so tests can subscribe to backend-emitted
  // events (e.g. "agents-data-changed"). mockIPC already ensures __TAURI_INTERNALS__
  // exists; we just add the listen property without clobbering invoke.
  (
    window as unknown as {
      __TAURI_INTERNALS__: {
        listen?: (event: string, cb: () => void) => Promise<() => void>;
      };
    }
  ).__TAURI_INTERNALS__.listen = async (event: string, cb: () => void) => {
    let listeners = tauriEventListeners.get(event);
    if (!listeners) {
      listeners = new Set();
      tauriEventListeners.set(event, listeners);
    }
    listeners.add(cb);
    return () => {
      tauriEventListeners.get(event)?.delete(cb);
    };
  };

  installed = true;
}
