import { QuickChatRoot } from "@/features/quickchat/QuickChatRoot";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Outlet, useLocation } from "@tanstack/react-router";
import { TaskChatPane } from "@/features/exchange/ui/TaskChatPane";
import { AppErrorBoundary } from "@/app/AppErrorBoundary";
import { toast } from "sonner";

import { deriveShellRoute } from "@/app/AppShell.helpers";
import {
  type AppShellContextValue,
  AppShellProvider,
} from "@/app/AppShellContext";
import * as BuzzTheme from "@/app/BuzzThemeSurfaces";
import { ResidentHarnessProvider } from "@/features/agents/ResidentHarnessContext";
import { ArtifactCanvasProvider } from "@/features/artifacts/ArtifactCanvasProvider";
import {
  RightCardsSlot,
  RightCardsSlotProvider,
} from "@/shared/layout/RightCardsSlot";
import { AppShellOverlays } from "@/app/AppShellOverlays";
import { usePopoutRequests } from "@/app/popout/usePopoutRequests";
import { LiftedPane } from "@/features/panes/LiftedPane";
import { AppTopChrome } from "@/app/AppTopChrome";
import { ShellLip } from "@/app/shell/ShellLip";
import {
  SHELL_FRAME_SLIDE_MS,
  shellFrameRailName,
  shellFrameSidebarStyle,
  useShellFrameRootAttribute,
} from "@/app/shell/shellFrame";
import { shellFrameLipName } from "@/app/shell/placeRails/PlaceLipName";
import { ShellPlacesColumn } from "@/app/shell/ShellPlacesColumn";
import { useSettingsClose } from "@/app/shell/useSettingsClose";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { getOverrides } from "@/shared/features";
import { resolveHomeBaseEnabled } from "@/shared/features/homeBase";
import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { preloadPrimaryNavigationSurfaces } from "@/app/navigation/preloadPrimarySurfaces";
import { useBackForwardControls } from "@/app/navigation/useBackForwardControls";
import { useChannelBrowserDialog } from "@/app/useChannelBrowserDialog";
import { useMarkAsReadShortcuts } from "@/app/useMarkAsReadShortcuts";
import { useSettingsShortcuts } from "@/app/useSettingsShortcuts";
import { useAppShellDesktopNotifications } from "@/app/useAppShellDesktopNotifications";
import { useWaitingCardNotifications } from "@/features/notifications/useWaitingCardNotifications";
import { useAppShellLifecycleEffects } from "@/app/useAppShellLifecycleEffects";
import { HomeAwayWatch } from "@/features/dashboard/HomeAwayWatch";
import { useThreadActivityFeedItems } from "@/app/useThreadActivityFeedItems";
import { useTauriWindowDrag } from "@/app/useTauriWindowDrag";
import { useWebviewZoomShortcuts } from "@/app/useWebviewZoomShortcuts";
import { useMessageTextSizeRoot } from "@/features/messages/lib/messageTextSizePreference";
import {
  channelsQueryKey,
  useChannelsQuery,
  useCreateChannelMutation,
  useHideDmMutation,
  useOpenDmMutation,
} from "@/features/channels/hooks";
import { useUnreadChannels } from "@/features/channels/useUnreadChannels";
import {
  assignRoomProject,
  useRoomProjects,
} from "@/features/channels/lib/roomProjects";
import {
  ConversationWorkspaceProvider,
  OPEN_CONVERSATION_IN_PANE_EVENT,
  useConversationWorkspaceController,
  type WorkspaceConversationRef,
} from "@/features/conversation-workspace";
import { msgContextKey } from "@/features/channels/readState/readStateFormat";
import { useMembershipNotifications } from "@/features/channels/useMembershipNotifications";
import { useFeedItemState } from "@/features/home/useFeedItemState";
import { useThreadFollows } from "@/features/messages/lib/useThreadFollows";
import { useNotificationSettings } from "@/features/notifications/hooks";
import { PreventSleepProvider } from "@/features/agents/usePreventSleep";
import {
  type ProjectCreationEnvironment,
  ProjectCreationProvider,
} from "@/features/projects/useRoomProjectCreation";
import { requestOpenCreateAgent } from "@/features/agents/openCreateAgentEvent";
import { useAgentsDataRefresh } from "@/features/agents/lib/useAgentsDataRefresh";
import { AutoRestartPolicy } from "@/features/agents/lib/useAutoRestartPolicy";
import { type HomeFeedCounts, HomeFeedWatch } from "@/app/HomeFeedWatch";
import { useRelayOrigin } from "@/shared/lib/useRelayOrigin";
import { usePersonaSync } from "@/features/agents/lib/usePersonaSync";
import { useExchangeSync } from "@/features/exchange/useExchangeSync";
import { useAgentObserverIngestion } from "@/features/agents/useAgentObserverIngestion";
import { useBrainReviewNavigation } from "@/features/luca/brain/useBrainReviewNavigation";
import { usePolyphonicSurfaceNavigation } from "@/features/luca/usePolyphonicSurfaceNavigation";
import { CompanionSetupDialog } from "@/features/luca/CompanionSetupDialog";
import { CompanionAppControl } from "@/features/luca/CompanionAppControl";
import { AgentManagementDialogs } from "@/features/agents/ui/AgentManagementDialogs";
import { RepositoryConnectionProposalDialog } from "@/features/luca/brain/RepositoryConnectionProposalDialog";
import { RequestedAgentCreateDialogs } from "@/features/agents/ui/RequestedAgentCreateDialogs";
import {
  usePresenceSession,
  usePresenceSubscription,
} from "@/features/presence/hooks";
import {
  useSetUserStatusMutation,
  useUserStatusQuery,
  useUserStatusSubscription,
} from "@/features/user-status/hooks";
import { useCommunityEmojiLiveUpdates } from "@/features/custom-emoji/hooks";
import { useArchiveSync } from "@/features/local-archive/archiveSyncManager";
import { useObserverArchiveReconciliation } from "@/features/local-archive/useObserverArchiveSeed";
import { useAgentMetricArchiveSeed } from "@/features/local-archive/useAgentMetricArchiveSeed";
import { useProfileQuery } from "@/features/profile/hooks";
import { resolveSelfDisplayName } from "@/features/profile/lib/identity";
import { SendFeedbackController } from "@/features/settings/ui/SendFeedbackController";
import {
  DEFAULT_SETTINGS_SECTION,
  type SettingsSection,
  isSettingsSection,
  settingsSectionLabel,
} from "@/features/settings/ui/SettingsPanels";
import { HuddleBar, HuddleProvider } from "@/features/huddle";
import { useDueReminderBadgeCount } from "@/features/reminders/hooks";
import { RemindMeLaterProvider } from "@/features/reminders/ui/RemindMeLaterProvider";
import { useReminderNotifications } from "@/features/reminders/useReminderNotifications";
import { AppSidebar } from "@/features/sidebar/ui/AppSidebar";
import {
  CommunityRail,
  ShellCommunityMenuSource,
} from "@/features/sidebar/ui/CommunityRail";
import { useChannelMutes } from "@/features/sidebar/lib/useChannelMutes";
import { useChannelStars } from "@/features/sidebar/lib/useChannelStars";
import { useCommunities } from "@/features/communities/useCommunities";
import { useAddCommunityDialogState } from "@/features/communities/addCommunityPrefill";
import { AddCommunityDialog } from "@/features/communities/ui/AddCommunityDialog";
import type { Community } from "@/features/communities/types";
import { useApplyTemplate } from "@/features/channel-templates/useApplyTemplate";
import { relayClient } from "@/shared/api/relayClient";
import { useIdentityQuery } from "@/shared/api/hooks";
import { useRelayAutoHeal } from "@/shared/api/useRelayAutoHeal";
import { useDeferredStartup } from "@/shared/hooks/useDeferredStartup";
import { useWebviewScrollBoundaryLock } from "@/shared/hooks/useWebviewScrollBoundaryLock";
import { joinChannel } from "@/shared/api/tauri";
import type { ChannelVisibility, SearchHit } from "@/shared/api/types";
import { ChannelNavigationProvider } from "@/shared/context/ChannelNavigationContext";
import { useInboxSurfaceEnabled } from "@/shared/features/useInboxSurfaceEnabled";
import { MainInsetProvider } from "@/shared/layout/MainInsetContext";
import { chromeCssVarDefaults } from "@/shared/layout/chromeLayout";
import { cn } from "@/shared/lib/cn";
import { hasPrimaryShortcutModifier } from "@/shared/lib/platform";
import { useMessageDeepLinks } from "@/shared/useMessageDeepLinks";
import { SidebarInset, SidebarProvider } from "@/shared/ui/sidebar";
import { RelayConnectionOverlay } from "@/app/RelayConnectionOverlay";
import { useSidebarRelayConnectionCard } from "@/features/sidebar/ui/useSidebarRelayConnectionCard";
import { usePublishShellConnection } from "@/app/shell/useShellStatus";
import { NavigationTransition } from "@/shared/ui/NavigationTransition";

const SUPPORTS_VIEW_TRANSITIONS =
  typeof document !== "undefined" && "startViewTransition" in document;
import { SettingsLoadingFallback } from "@/features/settings/ui/SettingsLoadingFallback";

type SettingsScreenModule =
  typeof import("@/features/settings/ui/SettingsScreen");

/** Settings' code, once it has arrived (WP-25, Decided 5). */
let loadedSettingsScreen: SettingsScreenModule["SettingsScreen"] | null = null;
let settingsScreenLoad: Promise<SettingsScreenModule> | null = null;

/** Load Settings' code once; every caller shares the one request. A failed
 *  load is forgotten, so the next visit tries again. */
const NO_HOME_FEED_COUNTS: HomeFeedCounts = {
  homeBadgeCount: 0,
  homeBadgeCountExcludingHighPriority: 0,
};

function loadSettingsScreen(): Promise<SettingsScreenModule> {
  settingsScreenLoad ??= import("@/features/settings/ui/SettingsScreen").then(
    (module) => {
      loadedSettingsScreen = module.SettingsScreen;
      return module;
    },
    (cause: unknown) => {
      settingsScreenLoad = null;
      throw cause;
    },
  );
  return settingsScreenLoad;
}

const LazySettingsScreen = React.lazy(async () => {
  const module = await loadSettingsScreen();
  return { default: module.SettingsScreen };
});

/**
 * Settings opens at once under the frame (WP-25, Decided 5): its code loads
 * while the app is idle, and once it has, Settings renders straight away.
 * React.lazy would still suspend for a tick on its first render, and React
 * then holds the fallback for its reveal throttle (about 300 ms): the blank
 * card the first visit showed.
 */
function FrameSettingsScreen(
  props: React.ComponentProps<SettingsScreenModule["SettingsScreen"]>,
) {
  // Decided once, on mount: a visit that began lazily stays lazy, so the
  // panel never remounts (and loses what it holds) when the code arrives.
  const [Screen] = React.useState(() => loadedSettingsScreen);
  return Screen ? <Screen {...props} /> : <LazySettingsScreen {...props} />;
}

/** The one card (SHELL_SPEC.md, "The card"; SHELL_BUILD.md, WP-12): drawn
 *  once beneath the rail and what it opens, and never moved, so closing the
 *  rail folds it into the card. Its paint is shell-frame.css's. */
function ShellOneCard() {
  return (
    <div
      aria-hidden="true"
      data-luca-one-card=""
      data-testid="shell-one-card"
    />
  );
}

export function AppShell() {
  useWebviewZoomShortcuts();
  useMessageTextSizeRoot();
  useTauriWindowDrag();
  useWebviewScrollBoundaryLock();

  const communitiesHook = useCommunities();
  const hasCommunityRail = communitiesHook.communities.length > 1;
  const addCommunityDialog = useAddCommunityDialogState();
  const [isChannelManagementOpen, setIsChannelManagementOpen] =
    React.useState(false);
  const [managedChannelId, setManagedChannelId] = React.useState<string | null>(
    null,
  );
  const [searchFocusRequest, setSearchFocusRequest] = React.useState(0);
  const [isCreateChannelOpen, setIsCreateChannelOpen] = React.useState(false);
  const [createChannelProjectId, setCreateChannelProjectId] = React.useState<
    string | null
  >(null);
  const [isSendFeedbackOpen, setIsSendFeedbackOpen] = React.useState(false);
  const [isHuddleDrawerOpen, setIsHuddleDrawerOpen] = React.useState(false);
  const mainInsetRef = React.useRef<HTMLElement>(null);
  const location = useLocation();
  const queryClient = useQueryClient();
  const {
    goAgents,
    goArtifacts,
    goBrain,
    goChannel,
    goDashboard,
    goHome,
    goInbox,
    goMnemos,
    goNewMessage,
    goProject,
    goProjects,
    goPulse,
    goSettings,
    goWorkflows,
    closeSettings,
    openSearchHit,
  } = useAppNavigation();
  const { canGoBack, canGoForward, goBack, goForward } =
    useBackForwardControls();
  // Navigate home before switching communities so the outgoing channel URL is
  // cleared. Without this, ChannelScreen's read effect continues firing
  // markChannelRead({ topLevelOnly: true }) for the previous community's
  // channel, advancing its NIP-RS markers and causing the rail badge to vanish
  // on the next 30s poll (A→B→A→B disappearance bug).
  // Guard: skip goHome() when re-selecting the already-active community so
  // the current channel is not unexpectedly cleared.
  const handleSwitchCommunity = React.useCallback(
    (id: string) => {
      if (id !== communitiesHook.activeCommunity?.id) {
        void goHome();
      }
      communitiesHook.switchCommunity(id);
    },
    [
      goHome,
      communitiesHook.activeCommunity?.id,
      communitiesHook.switchCommunity,
    ],
  );
  // Product decision (owner, 2026-08-18): the Inbox is disabled for now — see
  // shared/features/inboxSurface.ts for the single value that turns it back
  // on. While it is off the nav item, the `/inbox` route, and every
  // inbox-derived badge count are suppressed; nothing else changes.
  const inboxSurfaceEnabled = useInboxSurfaceEnabled();
  // The shell's frame (SHELL_SPEC.md), a preview feature: the lip, the places
  // column and two cards. Off, everything below is as it was.
  const shellFrame = useShellFrameEnabled();
  // Home's switch, read as the shell's frame is: this shell already draws
  // again whenever a switch changes, so it adds no listener of its own.
  const homeAwayOn = resolveHomeBaseEnabled(getOverrides());
  useShellFrameRootAttribute(shellFrame);
  const { selectedChannelId, selectedView } = React.useMemo(
    () =>
      deriveShellRoute(location.pathname, {
        inboxEnabled: inboxSurfaceEnabled,
      }),
    [inboxSurfaceEnabled, location.pathname],
  );
  // Library, Agents and Activity bring their own canvas: the route root is
  // the floor host and paints the one focal card, so the shell's card steps
  // aside for them (BuzzThemeSurfaces.ContentSurface).
  // Under the shell's frame every route fills the one conversation card.
  const routeOwnsFloor =
    !shellFrame &&
    (selectedView === "artifacts" ||
      selectedView === "agents" ||
      selectedView === "pulse");
  const selectedProjectId = React.useMemo(() => {
    if (!location.pathname.startsWith("/projects/")) return null;
    const [, , rawProjectId] = location.pathname.split("/");
    return rawProjectId ? decodeURIComponent(rawProjectId) : null;
  }, [location.pathname]);
  // Settings lives in history so back returns to the previous app entry.
  const settingsOpen = location.pathname === "/settings";
  const locationSearchSection = (location.search as { section?: unknown })
    .section;
  const settingsSection: SettingsSection = isSettingsSection(
    locationSearchSection,
  )
    ? locationSearchSection
    : DEFAULT_SETTINGS_SECTION;
  const startupReady = useDeferredStartup();
  React.useEffect(() => {
    if (!startupReady) return;
    void preloadPrimaryNavigationSurfaces();
  }, [startupReady]);
  React.useEffect(() => {
    if (!startupReady || !shellFrame) return;
    loadSettingsScreen().catch(() => {
      // Opportunistic: the visit itself loads it again.
    });
  }, [shellFrame, startupReady]);
  const SettingsScreenComponent = shellFrame
    ? FrameSettingsScreen
    : LazySettingsScreen;

  const identityQuery = useIdentityQuery();
  const handleAddCommunity = React.useCallback(
    (community: Community) => {
      const id = communitiesHook.addCommunity({
        ...community,
        pubkey: community.pubkey ?? identityQuery.data?.pubkey,
      });
      handleSwitchCommunity(id);
    },
    [
      communitiesHook.addCommunity,
      handleSwitchCommunity,
      identityQuery.data?.pubkey,
    ],
  );
  const { mutedChannelIds, muteChannel, unmuteChannel } = useChannelMutes(
    identityQuery.data?.pubkey,
  );
  const { starredChannelIds, starChannel, unstarChannel } = useChannelStars(
    identityQuery.data?.pubkey,
  );
  usePersonaSync(identityQuery.data?.pubkey);
  // Owner-authored exchange records (kind 30178) — same lifecycle as the
  // persona sync, and reset with it on a community switch.
  useExchangeSync(identityQuery.data?.pubkey);
  useAgentsDataRefresh();
  // Chunk F: auto-restart drifted idle agents (per-agent opt-out, default ON).
  // Owner-global observer ingestion: receives + decrypts agent observer
  // frames and keeps derived active-turn liveness in sync app-wide, so no
  // individual screen/panel has to mount its own bridge for ingestion.
  // Intentionally mounted without a `startupReady`/identity guard: before
  // `currentPubkey` resolves the hook ingests managed agents only, and
  // relay-owned agents join automatically once identity arrives. Adding a
  // guard here would drop managed-agent coverage during startup.
  useAgentObserverIngestion();
  useBrainReviewNavigation();
  const companionNavigation = usePolyphonicSurfaceNavigation();
  // Kind 24200 is relay-ephemeral, so reconciliation runs eagerly (not
  // deferred) and unconditionally repairs the DB subscription on internal
  // builds — otherwise frames emitted before the listener opens are lost.
  const observerReconciled = useObserverArchiveReconciliation(
    identityQuery.data?.pubkey,
  );
  // useArchiveSync must wait for reconciliation, or listeners could open
  // before kind 24200 is guaranteed present in the subscription.
  useArchiveSync(observerReconciled);
  // Kind 44200 is relay-persisted (durable) and stays deferred: missed
  // startup frames can be replayed, so there's no ordering constraint.
  const deferredPubkey = startupReady ? identityQuery.data?.pubkey : undefined;
  useAgentMetricArchiveSeed(deferredPubkey);
  const profileQuery = useProfileQuery();
  useRelayAutoHeal();
  usePresenceSubscription();
  useUserStatusSubscription();
  useCommunityEmojiLiveUpdates();
  useMembershipNotifications(identityQuery.data?.pubkey);
  const presenceSession = usePresenceSession(deferredPubkey);
  const selfStatusQuery = useUserStatusQuery(
    deferredPubkey ? [deferredPubkey] : [],
  );
  const setUserStatusMutation = useSetUserStatusMutation(deferredPubkey);
  const notificationSettings = useNotificationSettings(
    identityQuery.data?.pubkey,
  );
  // Many parts rewrite media addresses from mediaUrl's cache as they draw,
  // without watching it; they used to catch up on the shell's next redraw.
  // The shell now redraws when the media routing resolves or changes (a few
  // times a session), so those parts still draw with it (WP-88).
  useRelayOrigin();
  // The home feed is read by a leaf that renders nothing (HomeFeedWatch);
  // the shell holds only its two counts, and only redraws when one changes.
  const [homeFeedCounts, setHomeFeedCounts] =
    React.useState<HomeFeedCounts>(NO_HOME_FEED_COUNTS);
  const takeHomeFeedCounts = React.useCallback((next: HomeFeedCounts) => {
    setHomeFeedCounts((current) =>
      current.homeBadgeCount === next.homeBadgeCount &&
      current.homeBadgeCountExcludingHighPriority ===
        next.homeBadgeCountExcludingHighPriority
        ? current
        : next,
    );
  }, []);
  const feedItemState = useFeedItemState(identityQuery.data?.pubkey);
  const channelsQuery = useChannelsQuery();
  const channels = channelsQuery.data ?? [];
  const projectByChannelId = useRoomProjects(
    channels,
    identityQuery.data?.pubkey,
    communitiesHook.activeCommunity?.relayUrl,
  );
  const availableWorkspaceConversations = React.useMemo(
    () =>
      channels.map((channel) => {
        const projectId = projectByChannelId.get(channel.id)?.id;
        return projectId
          ? { channelId: channel.id, projectId }
          : { channelId: channel.id };
      }),
    [channels, projectByChannelId],
  );
  const conversationWorkspace = useConversationWorkspaceController({
    availableConversations: channelsQuery.isFetched
      ? availableWorkspaceConversations
      : null,
    scope: {
      ownerPubkey: identityQuery.data?.pubkey,
      workspaceId: communitiesHook.activeCommunity?.id,
    },
  });
  const selectedWorkspaceProjectId = selectedChannelId
    ? projectByChannelId.get(selectedChannelId)?.id
    : undefined;

  React.useEffect(() => {
    if (selectedChannelId) {
      conversationWorkspace.dispatch({ type: "restore" });
      conversationWorkspace.replaceFocusedConversation(
        selectedWorkspaceProjectId
          ? {
              channelId: selectedChannelId,
              projectId: selectedWorkspaceProjectId,
            }
          : { channelId: selectedChannelId },
      );
      return;
    }
    conversationWorkspace.dispatch({ type: "hide" });
  }, [
    conversationWorkspace.dispatch,
    conversationWorkspace.replaceFocusedConversation,
    selectedChannelId,
    selectedWorkspaceProjectId,
  ]);

  React.useEffect(() => {
    const handleOpenInPane = (event: Event) => {
      const requested = (event as CustomEvent<WorkspaceConversationRef>).detail;
      if (!requested?.channelId) return;
      const projectId = projectByChannelId.get(requested.channelId)?.id;
      const conversation = projectId
        ? { channelId: requested.channelId, projectId }
        : { channelId: requested.channelId };
      const result = conversationWorkspace.openInNewPane(conversation);
      if (!result.opened) {
        toast.info("All four conversation panes are already in use.");
        return;
      }
      void goChannel(conversation.channelId);
    };
    window.addEventListener(OPEN_CONVERSATION_IN_PANE_EVENT, handleOpenInPane);
    return () => {
      window.removeEventListener(
        OPEN_CONVERSATION_IN_PANE_EVENT,
        handleOpenInPane,
      );
    };
  }, [conversationWorkspace.openInNewPane, goChannel, projectByChannelId]);
  useReminderNotifications(
    identityQuery.data?.pubkey,
    notificationSettings.settings,
    channels,
  );
  // A live mention reads the home feed again: the leaf that holds it
  // (HomeFeedWatch) is mounted for as long as the shell is.
  const refetchHomeFeedFromLiveSignal = React.useEffectEvent(() => {
    void queryClient.refetchQueries({ queryKey: ["home-feed"], exact: true });
  });
  const { refetch: refetchChannels } = channelsQuery;
  const channelsErrorMessage =
    channelsQuery.error instanceof Error
      ? channelsQuery.error.message
      : undefined;
  const relayConnectionCard = useSidebarRelayConnectionCard(
    channelsErrorMessage,
    communitiesHook.activeCommunity?.relayUrl,
  );
  // The one source for the status cards and their dots (WP-08b).
  usePublishShellConnection(relayConnectionCard, channelsErrorMessage);
  const memberChannels = React.useMemo(
    () => channels.filter((channel) => channel.isMember),
    [channels],
  );
  const sidebarChannels = React.useMemo(
    () => memberChannels.filter((channel) => channel.archivedAt === null),
    [memberChannels],
  );
  const activeChannel = React.useMemo(
    () =>
      selectedChannelId
        ? (channels.find((channel) => channel.id === selectedChannelId) ?? null)
        : null,
    [channels, selectedChannelId],
  );
  const managedChannel = React.useMemo(() => {
    const targetChannelId = managedChannelId ?? selectedChannelId;
    return targetChannelId
      ? (channels.find((channel) => channel.id === targetChannelId) ?? null)
      : null;
  }, [channels, managedChannelId, selectedChannelId]);

  const {
    handleChannelNotification,
    handleDmNotification,
    handleThreadReplyDesktopNotification,
  } = useAppShellDesktopNotifications({
    channels,
    goChannel,
    goHome,
    notificationSettings: notificationSettings.settings,
    openSearchHit,
    pubkey: identityQuery.data?.pubkey,
  });
  // A question or approval waits for you, and tells you once (WP-82).
  useWaitingCardNotifications({
    activeChannelId: selectedChannelId ?? null,
    mutedChannelIds,
    settings: notificationSettings.settings,
  });

  const {
    followedRootIds,
    isFollowing: isFollowingThread,
    followThread,
    unfollowThread,
  } = useThreadFollows(identityQuery.data?.pubkey);

  const {
    markAllChannelsRead,
    markChannelRead,
    markChannelUnread,
    unreadChannelIds,
    unreadChannelCounts,
    highPriorityUnreadChannelIds,
    unreadChannelNotificationCount,
    getEffectiveTimestamp: getChannelReadAt,
    getOwnTimestamp: getOwnReadAt,
    readStateVersion,
    setContextParentResolver,
    participatedRootIds,
    authoredRootIds,
    mentionedRootIds,
    threadActivityItems,
    mutedRootIds,
    muteThread,
    unmuteThread,
  } = useUnreadChannels(sidebarChannels, activeChannel, {
    pubkey: identityQuery.data?.pubkey,
    relayClient,
    relayUrl: communitiesHook.activeCommunity?.relayUrl,
    currentPubkey: identityQuery.data?.pubkey,
    mutedChannelIds,
    notifyForActiveChannel: notificationSettings.settings.notifyWhileViewing,
    onChannelMessage: handleChannelNotification,
    onDmMessage: handleDmNotification,
    onLiveMention: refetchHomeFeedFromLiveSignal,
    onThreadReplyDesktopNotification: handleThreadReplyDesktopNotification,
    followedRootIds,
  });

  const getThreadReadAt = React.useCallback(
    (rootId: string, channelId?: string | null) => {
      const threadReadAt = getOwnReadAt(`thread:${rootId}`);
      if (!channelId) {
        return threadReadAt;
      }

      const channelReadAt = getChannelReadAt(channelId);
      if (threadReadAt === null) {
        return channelReadAt;
      }
      if (channelReadAt === null) {
        return threadReadAt;
      }
      return Math.max(threadReadAt, channelReadAt);
    },
    [getChannelReadAt, getOwnReadAt],
  );

  const markThreadRead = React.useCallback(
    (rootId: string, timestamp: number) => {
      markChannelRead(
        `thread:${rootId}`,
        new Date(timestamp * 1_000).toISOString(),
      );
    },
    [markChannelRead],
  );

  // Per-message read frontier (LP4 v3): effective(msg:<id>) folds through the
  // channel, so a channel-read clears messages older than the top-level frontier.
  const getMessageReadAt = React.useCallback(
    (messageId: string) => getChannelReadAt(msgContextKey(messageId)),
    [getChannelReadAt],
  );
  const markMessageRead = React.useCallback(
    (messageId: string, timestamp: number) =>
      markChannelRead(
        msgContextKey(messageId),
        new Date(timestamp * 1_000).toISOString(),
      ),
    [markChannelRead],
  );
  const threadActivityFeedItems = useThreadActivityFeedItems(
    threadActivityItems,
    mutedRootIds,
    channels,
  );

  // Badge count consumes the shared NIP-RS read-state from useUnreadChannels
  // (worked out in HomeFeedWatch, below).
  const { homeBadgeCount, homeBadgeCountExcludingHighPriority } =
    homeFeedCounts;

  const dueReminderBadge = useDueReminderBadgeCount(
    identityQuery.data?.pubkey,
    notificationSettings.settings.homeBadgeEnabled,
  );
  // Both counts below are inbox-derived: they are rendered on the Inbox nav
  // item and folded into the app/dock badge. With the Inbox off there is
  // nowhere to act on them, so they must not inflate any badge. Channel and
  // DM unread state is tracked separately (useUnreadChannels) and is
  // untouched by this gate.
  const inboxSidebarBadgeCount = inboxSurfaceEnabled
    ? homeBadgeCount + dueReminderBadge
    : 0;
  const inboxAppBadgeCount = inboxSurfaceEnabled
    ? homeBadgeCountExcludingHighPriority
    : 0;
  const isNotifiedForThread = React.useCallback(
    (rootId: string) =>
      !mutedRootIds.has(rootId) &&
      (followedRootIds.has(rootId) ||
        participatedRootIds.has(rootId) ||
        authoredRootIds.has(rootId) ||
        mentionedRootIds.has(rootId)),
    [
      followedRootIds,
      mutedRootIds,
      participatedRootIds,
      authoredRootIds,
      mentionedRootIds,
    ],
  );

  const handleFollowThread = React.useCallback(
    (rootId: string) => {
      followThread(rootId);
      unmuteThread(rootId);
    },
    [followThread, unmuteThread],
  );

  const handleUnfollowThread = React.useCallback(
    (rootId: string) => {
      unfollowThread(rootId);
      muteThread(rootId);
    },
    [unfollowThread, muteThread],
  );

  const createChannelMutation = useCreateChannelMutation(),
    createForumMutation = useCreateChannelMutation();
  const { applyCanvas, applyAgents } = useApplyTemplate();
  const openDmMutation = useOpenDmMutation();
  const hideDmMutation = useHideDmMutation();
  const {
    browseDialogType,
    browseInitialTab,
    openBrowseChannels: handleOpenBrowseChannels,
    onBrowseDialogOpenChange: handleBrowseDialogOpenChange,
    getCreateSuccess,
  } = useChannelBrowserDialog(() => void refetchChannels());
  const handleOpenSearch = React.useCallback(() => {
    setSearchFocusRequest((request) => request + 1);
    void refetchChannels();
  }, [refetchChannels]);

  const handleBrowseChannelJoin = React.useCallback(
    async (channelId: string) => {
      await joinChannel(channelId);
      await queryClient.invalidateQueries({ queryKey: channelsQueryKey });
    },
    [queryClient],
  );

  const handleCreateChannel = React.useCallback(
    async (
      {
        description,
        name,
        visibility,
        ttlSeconds,
        templateId,
      }: {
        name: string;
        description?: string;
        visibility: ChannelVisibility;
        ttlSeconds?: number;
        templateId?: string;
      },
      onCreated?: (channelId: string) => void | Promise<void>,
      // A resident's project card creates without leaving the conversation.
      options?: { navigate?: boolean },
    ) => {
      const createdChannel = await createChannelMutation.mutateAsync({
        name,
        description,
        channelType: "stream",
        visibility,
        ttlSeconds,
      });

      await applyCanvas(templateId, createdChannel.id, name);
      if (createChannelProjectId) {
        const assigned = assignRoomProject(
          identityQuery.data?.pubkey,
          communitiesHook.activeCommunity?.relayUrl,
          createdChannel.id,
          createChannelProjectId,
        );
        if (!assigned) {
          throw new Error(
            "The room was created, but it could not be added to the project.",
          );
        }
      }
      if (options?.navigate !== false) await goChannel(createdChannel.id);
      try {
        await onCreated?.(createdChannel.id);
      } finally {
        setCreateChannelProjectId(null);
        void applyAgents(templateId, createdChannel.id);
      }
    },
    [
      applyAgents,
      applyCanvas,
      communitiesHook.activeCommunity?.relayUrl,
      createChannelMutation,
      createChannelProjectId,
      goChannel,
      identityQuery.data?.pubkey,
    ],
  );

  const projectCreation = React.useMemo(
    () => ({
      ownerPubkey: identityQuery.data?.pubkey,
      relayUrl: communitiesHook.activeCommunity?.relayUrl,
      createChat: handleCreateChannel,
    }),
    [
      communitiesHook.activeCommunity?.relayUrl,
      handleCreateChannel,
      identityQuery.data?.pubkey,
    ],
  );

  const handleCreateForum = React.useCallback(
    async ({
      description,
      name,
      visibility,
      ttlSeconds,
      templateId,
    }: {
      name: string;
      description?: string;
      visibility: ChannelVisibility;
      ttlSeconds?: number;
      templateId?: string;
    }) => {
      const createdForum = await createForumMutation.mutateAsync({
        name,
        description,
        channelType: "forum",
        visibility,
        ttlSeconds,
      });

      await applyCanvas(templateId, createdForum.id, name);
      await goChannel(createdForum.id);
      void applyAgents(templateId, createdForum.id);
    },
    [applyAgents, applyCanvas, createForumMutation, goChannel],
  );

  // The channel browser can create either a stream or a forum depending on
  // which section opened it. Route to the matching handler.
  const handleBrowseChannelCreate = React.useCallback(
    async (input: {
      name: string;
      description?: string;
      visibility: ChannelVisibility;
      ttlSeconds?: number;
      templateId?: string;
    }) => {
      if (browseDialogType === "forum") {
        await handleCreateForum(input);
      } else {
        await handleCreateChannel(input, getCreateSuccess() ?? undefined);
      }
    },
    [
      browseDialogType,
      handleCreateChannel,
      handleCreateForum,
      getCreateSuccess,
    ],
  );

  const handleHideDm = React.useCallback(
    async (channelId: string) => {
      try {
        await hideDmMutation.mutateAsync(channelId);
      } catch {
        return;
      }

      if (selectedChannelId === channelId) {
        void goHome();
      }
    },
    [goHome, hideDmMutation, selectedChannelId],
  );

  const handleOpenSettings = React.useCallback(
    (section: SettingsSection = DEFAULT_SETTINGS_SECTION) => {
      setIsChannelManagementOpen(false);
      void goSettings(section);
    },
    [goSettings],
  );

  // Under the frame a section is a history step, as every place's pick is
  // (WP-17), so closing steps back past them all (useSettingsClose).
  const goChats = React.useCallback(() => void goHome(), [goHome]);
  const handleCloseSettings = useSettingsClose({
    close: closeSettings,
    framed: shellFrame,
    goChats,
    settingsOpen,
  });

  // Without the frame, section switches rewrite the settings entry rather
  // than stacking one history entry per section, so back always exits
  // settings in one step.
  const handleSettingsSectionChange = React.useCallback(
    (section: SettingsSection) => {
      void goSettings(section, { replace: !shellFrame });
    },
    [goSettings, shellFrame],
  );

  const handleOpenSearchResult = React.useCallback(
    (hit: SearchHit) => {
      void openSearchHit(hit);
    },
    [openSearchHit],
  );

  useAppShellLifecycleEffects({
    homeBadgeCountExcludingHighPriority: inboxAppBadgeCount,
    unreadChannelIds,
    unreadChannelNotificationCount,
  });

  // Pop-out chat windows delegate the two things a second window must not do
  // for itself: publishing a NIP-RS read marker (one publisher, no slot
  // races) and taking this window's focus.
  usePopoutRequests({
    dockChannel: (channelId: string) => {
      const channel = channels.find((candidate) => candidate.id === channelId);
      if (!channel) return;
      const projectId = projectByChannelId.get(channelId)?.id;
      conversationWorkspace.dockConversation(
        projectId ? { channelId, projectId } : { channelId },
      );
      void goChannel(channelId);
    },
    markChannelRead,
  });

  // Dispatch `buzz://message` deep links into the router.
  useMessageDeepLinks();

  const handleOpenNewDm = React.useCallback(() => {
    // Explicit New conversation commands hand focus to the incoming recipient
    // field. If the owner focuses elsewhere before it mounts, that choice wins.
    if (
      location.pathname !== "/messages/new" &&
      document.activeElement instanceof HTMLElement
    ) {
      document.activeElement.blur();
    }
    void goNewMessage();
  }, [goNewMessage, location.pathname]);
  const handleOpenCreateChannel = React.useCallback((projectId?: string) => {
    setCreateChannelProjectId(projectId ?? null);
    setIsCreateChannelOpen(true);
  }, []);
  React.useLayoutEffect(() => {
    // Settings has no Search or New conversation of its own, except under the
    // frame, where the places column offers both: there their keys stay live.
    if (settingsOpen && !shellFrame) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (!hasPrimaryShortcutModifier(event) || event.altKey || event.repeat) {
        return;
      }

      // A focused surface may claim the shortcut first — e.g. the composer
      // consumes ⌘K to open the link editor when text is selected. Its
      // element-level handler runs before this window-level bubble listener
      // and calls `preventDefault()`; respect that instead of also opening
      // the global dialog.
      if (event.defaultPrevented) {
        return;
      }

      const key = event.key.toLowerCase();
      if (settingsOpen && !(key === "k" || (key === "n" && !event.shiftKey))) {
        return;
      }

      if (key === "k" && !event.shiftKey) {
        event.preventDefault();
        handleOpenSearch();
        return;
      }

      if (key === "k" && event.shiftKey) {
        event.preventDefault();
        handleOpenNewDm();
        return;
      }

      if (key === "n" && event.shiftKey) {
        event.preventDefault();
        handleOpenCreateChannel();
        return;
      }

      if (key === "n" && !event.shiftKey) {
        event.preventDefault();
        handleOpenNewDm();
        return;
      }

      if (key === "o" && event.shiftKey) {
        event.preventDefault();
        handleOpenBrowseChannels();
        return;
      }

      if (key === "a" && event.shiftKey) {
        event.preventDefault();
        void goHome();
        return;
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    handleOpenBrowseChannels,
    handleOpenNewDm,
    handleOpenCreateChannel,
    handleOpenSearch,
    goHome,
    settingsOpen,
    shellFrame,
  ]);
  useSettingsShortcuts({
    onClose: handleCloseSettings,
    onOpenSettings: handleOpenSettings,
    open: settingsOpen,
  });
  useMarkAsReadShortcuts({
    activeChannelId: activeChannel?.id ?? null,
    activeChannelLastMessageAt: activeChannel?.lastMessageAt,
    markAllChannelsRead,
    markChannelRead,
    selectedView,
  });

  // The one places column (WP-17, 4): the same element in Settings and in
  // every other place, at the same position in the frame's row, so it is
  // never unmounted between them and its mark slides.
  const shellPlacesColumn = shellFrame ? (
    <ShellPlacesColumn
      channels={sidebarChannels}
      onSelectHome={() => void goHome()}
      selectedChannelId={selectedChannelId}
      selectedView={
        settingsOpen ? "settings" : selectedChannelId ? "channel" : selectedView
      }
      avatarMenu={{
        isPresencePending: presenceSession.isPending,
        onClearUserStatus: () =>
          setUserStatusMutation.mutate({
            text: "",
            emoji: "",
          }),
        onOpenSettings: handleOpenSettings,
        onSendFeedback: () => setIsSendFeedbackOpen(true),
        onSetPresenceStatus: (status) => presenceSession.setStatus(status),
        onSetUserStatus: (text, emoji) =>
          setUserStatusMutation.mutate({
            text,
            emoji,
          }),
        profile: profileQuery.data,
        resolvedDisplayName: resolveSelfDisplayName({
          identityDisplayName: identityQuery.data?.displayName,
          profileDisplayName: profileQuery.data?.displayName,
          pubkey: identityQuery.data?.pubkey,
        }),
        selfPresenceStatus: presenceSession.currentStatus,
        selfUserStatus: deferredPubkey
          ? (selfStatusQuery.data?.[deferredPubkey.toLowerCase()] ?? undefined)
          : undefined,
      }}
      places={{
        hasUnread: unreadChannelIds.size > 0,
        onSelectDashboard: () => void goDashboard(),
        onSelectAgents: () => void goAgents(),
        onSelectArtifacts: () => void goArtifacts(),
        onSelectMnemos: () => void goMnemos(),
        // In Settings already: pressing it keeps your place.
        onSelectSettings: settingsOpen ? () => {} : handleOpenSettings,
      }}
      search={{
        channels,
        currentPubkey: identityQuery.data?.pubkey,
        fallbackDisplayName: identityQuery.data?.displayName,
        focusRequest: searchFocusRequest,
        onBrowseChannels: handleOpenBrowseChannels,
        onCreateAgent: () => requestOpenCreateAgent(),
        // The create dialog lives with the rail: from
        // Settings, leave it, then open it there.
        onCreateChannel: () => {
          if (settingsOpen) void goHome();
          handleOpenCreateChannel();
        },
        onOpenChannel: (channelId) => void goChannel(channelId),
        onOpenDm: async ({ pubkeys }) => {
          try {
            const directMessage = await openDmMutation.mutateAsync({
              pubkeys,
            });
            await goChannel(directMessage.id);
          } catch (error) {
            toast.error("Couldn't open the conversation", {
              description:
                error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
        onOpenResult: handleOpenSearchResult,
        suggestionChannels: sidebarChannels,
      }}
    />
  ) : null;

  // One value while nothing in it changes, so the shell redrawing does not
  // redraw every reader of it (WP-88).
  const openChannelManagement = React.useCallback((channelId?: string) => {
    setManagedChannelId(typeof channelId === "string" ? channelId : null);
    setIsChannelManagementOpen(true);
  }, []);
  const isThreadMuted = React.useCallback(
    (rootId: string) => mutedRootIds.has(rootId),
    [mutedRootIds],
  );
  const appShellValue = React.useMemo<AppShellContextValue>(
    () => ({
      markAllChannelsRead,
      markChannelRead,
      markChannelUnread,
      openBrowseChannels: handleOpenBrowseChannels,
      openCreateChannel: handleOpenCreateChannel,
      openChannelManagement,
      getChannelReadAt,
      unreadChannelIds,
      getThreadReadAt,
      markThreadRead,
      getMessageReadAt,
      markMessageRead,
      readStateVersion,
      setContextParentResolver,
      followThread: handleFollowThread,
      unfollowThread: handleUnfollowThread,
      isFollowingThread,
      isNotifiedForThread,
      isThreadMuted,
      threadActivityItems,
      threadActivityFeedItems,
      feedItemState,
      onOpenSettings: handleOpenSettings,
    }),
    [
      markAllChannelsRead,
      markChannelRead,
      markChannelUnread,
      handleOpenBrowseChannels,
      handleOpenCreateChannel,
      openChannelManagement,
      getChannelReadAt,
      unreadChannelIds,
      getThreadReadAt,
      markThreadRead,
      getMessageReadAt,
      markMessageRead,
      readStateVersion,
      setContextParentResolver,
      handleFollowThread,
      handleUnfollowThread,
      isFollowingThread,
      isNotifiedForThread,
      isThreadMuted,
      threadActivityItems,
      threadActivityFeedItems,
      feedItemState,
      handleOpenSettings,
    ],
  );

  return (
    <PreventSleepProvider>
      <AutoRestartPolicy />
      <HomeFeedWatch
        channels={channels}
        extraInboxItems={threadActivityFeedItems}
        getChannelReadAt={getChannelReadAt}
        getMessageReadAt={getMessageReadAt}
        getThreadReadAt={getThreadReadAt}
        highPriorityChannelIds={highPriorityUnreadChannelIds}
        isHomeActive={
          (selectedView === "home" || selectedView === "inbox") && !settingsOpen
        }
        localUnreadFeedIds={feedItemState.unreadSet}
        mutedChannelIds={mutedChannelIds}
        onCounts={takeHomeFeedCounts}
        pubkey={identityQuery.data?.pubkey}
        readStateVersion={readStateVersion}
        setDesktopEnabled={notificationSettings.setDesktopEnabled}
        settings={notificationSettings.settings}
      />
      <ChannelNavigationProvider channels={channels}>
        <AppShellProvider framed={shellFrame} value={appShellValue}>
          <QuickChatRoot
            onOpenConversation={(id) => {
              // One destination, including when the canonical DM is already open.
              void goChannel(id);
            }}
            onOpenAgentSetup={() => requestOpenCreateAgent()}
          >
            <HuddleProvider>
              <RemindMeLaterProvider pubkey={identityQuery.data?.pubkey}>
                <div
                  className="buzz-huddle-shell relative h-dvh overflow-hidden overscroll-none"
                  data-huddle-open={isHuddleDrawerOpen}
                >
                  <div
                    className={cn(
                      "buzz-huddle-app-surface z-10 flex min-h-0 flex-row overflow-hidden bg-background",
                      // In the frame the surface stays whole: the cards make
                      // room for the bar instead (shell-huddle.css).
                      isHuddleDrawerOpen &&
                        !shellFrame &&
                        "buzz-huddle-app-surface-open",
                    )}
                  >
                    <BuzzTheme.GradientLayer />
                    {/* Under the frame the strip goes: its communities are
                        in the avatar's menu (SHELL_SPEC.md, Decided, 1). */}
                    {hasCommunityRail
                      ? React.createElement(
                          shellFrame ? ShellCommunityMenuSource : CommunityRail,
                          {
                            activeCommunityId:
                              communitiesHook.activeCommunity?.id ?? null,
                            onAddCommunity: addCommunityDialog.openDialog,
                            onRemoveCommunity: communitiesHook.removeCommunity,
                            onSwitchCommunity: handleSwitchCommunity,
                            onUpdateCommunity: communitiesHook.updateCommunity,
                            communities: communitiesHook.communities,
                          },
                        )
                      : null}
                    {/* Under the frame Add community is in the avatar's menu,
                        which Settings keeps, so its dialog lives here, on
                        every route, rather than in the rail. */}
                    {shellFrame ? (
                      <AddCommunityDialog
                        onOpenChange={addCommunityDialog.onOpenChange}
                        onSubmit={handleAddCommunity}
                        open={addCommunityDialog.open}
                        prefill={addCommunityDialog.prefill}
                      />
                    ) : null}
                    <ConversationWorkspaceProviders
                      controller={conversationWorkspace}
                      projectCreation={projectCreation}
                    >
                      <SidebarProvider
                        className="min-h-0 flex-1 flex-col overflow-hidden"
                        style={shellFrame ? shellFrameSidebarStyle : undefined}
                      >
                        {shellFrame ? (
                          <ShellLip
                            canGoBack={canGoBack}
                            canGoForward={canGoForward}
                            channel={settingsOpen ? null : activeChannel}
                            currentPubkey={identityQuery.data?.pubkey}
                            home={
                              activeChannel && !settingsOpen
                                ? projectByChannelId.get(activeChannel.id)
                                    ?.label
                                : undefined
                            }
                            onGoBack={goBack}
                            onGoForward={goForward}
                            pageName={
                              settingsOpen
                                ? settingsSectionLabel(settingsSection, true)
                                : shellFrameLipName(selectedView)
                            }
                            railName={
                              settingsOpen
                                ? "section list"
                                : shellFrameRailName(selectedView)
                            }
                          />
                        ) : null}
                        {!settingsOpen && !shellFrame ? (
                          <AppTopChrome
                            canGoBack={canGoBack}
                            canGoForward={canGoForward}
                            hasCommunityRail={hasCommunityRail}
                            onGoBack={goBack}
                            onGoForward={goForward}
                          />
                        ) : null}
                        {settingsOpen ? (
                          <div
                            className="flex min-h-0 flex-1 overflow-hidden"
                            data-luca-frame-row={shellFrame ? "" : undefined}
                            data-luca-settings-frame={
                              shellFrame ? "" : undefined
                            }
                          >
                            {shellFrame ? <ShellOneCard /> : null}
                            {/* The one places column, at the same place in
                                both rows, so it stays mounted (WP-17, 4). */}
                            {shellPlacesColumn}
                            {/* One broken settings panel must not take the
                                rail and every conversation with it. */}
                            <AppErrorBoundary screen="Settings">
                              <React.Suspense
                                fallback={
                                  <SettingsLoadingFallback frame={shellFrame} />
                                }
                              >
                                <SettingsScreenComponent
                                  currentPubkey={identityQuery.data?.pubkey}
                                  fallbackDisplayName={
                                    identityQuery.data?.displayName
                                  }
                                  isUpdatingDesktopNotifications={
                                    notificationSettings.isUpdatingDesktopEnabled
                                  }
                                  notificationErrorMessage={
                                    notificationSettings.errorMessage
                                  }
                                  notificationPermission={
                                    notificationSettings.permission
                                  }
                                  notificationSettings={
                                    notificationSettings.settings
                                  }
                                  onClose={handleCloseSettings}
                                  onSectionChange={handleSettingsSectionChange}
                                  onSetDesktopNotificationsEnabled={
                                    notificationSettings.setDesktopEnabled
                                  }
                                  onSetHomeBadgeEnabled={
                                    notificationSettings.setHomeBadgeEnabled
                                  }
                                  onSetSlotAlertsEnabled={
                                    notificationSettings.setSlotAlertsEnabled
                                  }
                                  onSetNotifyWhileViewing={
                                    notificationSettings.setNotifyWhileViewing
                                  }
                                  onSetAllSlotAlertsEnabled={
                                    notificationSettings.setAllSlotAlertsEnabled
                                  }
                                  onSetSoundForSlot={
                                    notificationSettings.setSoundForSlot
                                  }
                                  section={settingsSection}
                                />
                              </React.Suspense>
                            </AppErrorBoundary>
                          </div>
                        ) : (
                          <div
                            className="flex min-h-0 flex-1 overflow-hidden"
                            data-luca-frame-row={shellFrame ? "" : undefined}
                          >
                            {shellFrame ? <ShellOneCard /> : null}
                            {shellPlacesColumn}
                            <AppSidebar
                              activeCommunity={communitiesHook.activeCommunity}
                              channels={sidebarChannels}
                              currentPubkey={identityQuery.data?.pubkey}
                              errorMessage={channelsErrorMessage}
                              fallbackDisplayName={
                                identityQuery.data?.displayName
                              }
                              homeBadgeCount={inboxSidebarBadgeCount}
                              addCommunityPrefill={addCommunityDialog.prefill}
                              isAddCommunityOpen={
                                !shellFrame && addCommunityDialog.open
                              }
                              relayConnectionCard={relayConnectionCard}
                              isCreatingChannel={
                                createChannelMutation.isPending
                              }
                              isCreatingForum={createForumMutation.isPending}
                              isLoading={channelsQuery.isLoading}
                              isCreateChannelOpen={isCreateChannelOpen}
                              isPresencePending={presenceSession.isPending}
                              onAddCommunity={handleAddCommunity}
                              onAddCommunityOpenChange={
                                addCommunityDialog.onOpenChange
                              }
                              onNewMessage={handleOpenNewDm}
                              onCreateChannelOpenChange={(open) => {
                                setIsCreateChannelOpen(open);
                                if (!open) setCreateChannelProjectId(null);
                              }}
                              onOpenAddCommunity={addCommunityDialog.openDialog}
                              onSendFeedback={() => setIsSendFeedbackOpen(true)}
                              onUpdateCommunity={
                                communitiesHook.updateCommunity
                              }
                              onRemoveCommunity={
                                communitiesHook.removeCommunity
                              }
                              onSwitchCommunity={handleSwitchCommunity}
                              onCreateAgent={() => requestOpenCreateAgent()}
                              selfPresenceStatus={presenceSession.currentStatus}
                              communities={communitiesHook.communities}
                              onCreateChannel={handleCreateChannel}
                              onCreateForum={handleCreateForum}
                              onHideDm={handleHideDm}
                              onMarkAllChannelsRead={markAllChannelsRead}
                              onMarkChannelRead={markChannelRead}
                              onMarkChannelUnread={markChannelUnread}
                              onBrowseChannels={handleOpenBrowseChannels}
                              onOpenDm={async ({ pubkeys }) => {
                                // A thread that fails to open says so where the
                                // owner is looking, then rethrows so the caller
                                // stays put instead of pretending to navigate.
                                try {
                                  const directMessage =
                                    await openDmMutation.mutateAsync({
                                      pubkeys,
                                    });
                                  await goChannel(directMessage.id);
                                } catch (error) {
                                  toast.error(
                                    "Couldn't open the conversation",
                                    {
                                      description:
                                        error instanceof Error
                                          ? error.message
                                          : String(error),
                                    },
                                  );
                                  throw error;
                                }
                              }}
                              onSelectAgents={() => void goAgents()}
                              onSelectArtifacts={() => void goArtifacts()}
                              onSelectBrain={() => void goBrain()}
                              onSelectChannel={(channelId) =>
                                void goChannel(channelId)
                              }
                              onSelectProject={(projectId, preferredRoomId) => {
                                if (preferredRoomId) {
                                  void goChannel(preferredRoomId);
                                  return;
                                }
                                void goProject(projectId);
                              }}
                              onOpenSearchResult={handleOpenSearchResult}
                              searchChannels={channels}
                              searchFocusRequest={searchFocusRequest}
                              onSelectHome={() => void goHome()}
                              onSelectInbox={() =>
                                void (inboxSurfaceEnabled
                                  ? goInbox()
                                  : goHome())
                              }
                              onSelectProjects={() => void goProjects()}
                              onSelectPulse={() => void goPulse()}
                              onSelectSettings={handleOpenSettings}
                              onSelectWorkflows={() => void goWorkflows()}
                              onSetPresenceStatus={(status) =>
                                presenceSession.setStatus(status)
                              }
                              onSetUserStatus={(text, emoji) =>
                                setUserStatusMutation.mutate({ text, emoji })
                              }
                              onClearUserStatus={() =>
                                setUserStatusMutation.mutate({
                                  text: "",
                                  emoji: "",
                                })
                              }
                              profile={profileQuery.data}
                              selfUserStatus={
                                deferredPubkey
                                  ? (selfStatusQuery.data?.[
                                      deferredPubkey.toLowerCase()
                                    ] ?? undefined)
                                  : undefined
                              }
                              selectedChannelId={selectedChannelId}
                              selectedProjectId={selectedProjectId}
                              selectedView={
                                selectedChannelId ? "channel" : selectedView
                              }
                              unreadChannelIds={unreadChannelIds}
                              unreadChannelCounts={unreadChannelCounts}
                              mutedChannelIds={mutedChannelIds}
                              onMuteChannel={muteChannel}
                              onUnmuteChannel={unmuteChannel}
                              starredChannelIds={starredChannelIds}
                              onStarChannel={starChannel}
                              onUnstarChannel={unstarChannel}
                            />
                            <MainInsetProvider mainInsetRef={mainInsetRef}>
                              <SidebarInset
                                ref={mainInsetRef}
                                className="isolate min-h-0 min-w-0 overflow-hidden bg-sidebar"
                                data-buzz-glass-inset
                                data-buzz-shadow-viewport
                                style={
                                  chromeCssVarDefaults as React.CSSProperties
                                }
                              >
                                <RightCardsSlotProvider>
                                  <ArtifactCanvasProvider>
                                    <ResidentHarnessProvider>
                                      <div
                                        className="relative flex min-h-0 min-w-0 flex-1 flex-row"
                                        // The floor region AROUND the focal card:
                                        // the card's margins expose this host, so
                                        // floor and card are separate elements
                                        // (one role each). Routes that bring their
                                        // own canvas (artifacts/agents/pulse)
                                        // stamp the host on their route root
                                        // instead — exactly one host per route.
                                        data-luca-floor-host={
                                          routeOwnsFloor ? undefined : true
                                        }
                                      >
                                        <BuzzTheme.ContentSurface
                                          card={!routeOwnsFloor}
                                        >
                                          <AppErrorBoundary screen="This conversation">
                                            {SUPPORTS_VIEW_TRANSITIONS ? (
                                              /* The content plane. Route changes
                                           snapshot exactly this element —
                                           navigation-transitions.css owns
                                           its motion; the frame around it
                                           cannot move. */
                                              <div className="flex min-h-0 flex-1 flex-col [view-transition-name:luca-content]">
                                                <Outlet />
                                              </div>
                                            ) : (
                                              <NavigationTransition
                                                className="flex min-h-0 flex-1 flex-col"
                                                contentClassName="flex min-h-0 flex-1 flex-col"
                                                transitionKey={
                                                  location.pathname
                                                }
                                                variant={
                                                  selectedChannelId
                                                    ? "conversation"
                                                    : "route"
                                                }
                                              >
                                                <Outlet />
                                              </NavigationTransition>
                                            )}
                                          </AppErrorBoundary>
                                        </BuzzTheme.ContentSurface>
                                        <RightCardsSlot />
                                        <TaskChatPane />
                                      </div>
                                    </ResidentHarnessProvider>
                                  </ArtifactCanvasProvider>
                                </RightCardsSlotProvider>
                              </SidebarInset>
                            </MainInsetProvider>
                            <RelayConnectionOverlay
                              card={relayConnectionCard}
                              errorMessage={channelsErrorMessage}
                              hasCommunityRail={hasCommunityRail}
                              isHuddleDrawerOpen={isHuddleDrawerOpen}
                            />
                          </div>
                        )}
                        <RequestedAgentCreateDialogs />
                        <AgentManagementDialogs />
                        <CompanionSetupDialog
                          request={companionNavigation.companionReview}
                          onClose={companionNavigation.closeCompanionReview}
                        />
                        <CompanionAppControl
                          control={companionNavigation.appControl.visible}
                          onStop={companionNavigation.appControl.stop}
                        />
                        <RepositoryConnectionProposalDialog
                          ownerPubkey={identityQuery.data?.pubkey}
                        />
                        {homeAwayOn ? <HomeAwayWatch main /> : null}
                        <AppShellOverlays
                          activeChannel={managedChannel}
                          browseDialogType={browseDialogType}
                          browseInitialTab={browseInitialTab}
                          channels={channels}
                          currentPubkey={identityQuery.data?.pubkey}
                          isChannelManagementOpen={isChannelManagementOpen}
                          isCreatingBrowseChannel={
                            createChannelMutation.isPending ||
                            createForumMutation.isPending
                          }
                          onBrowseChannelJoin={handleBrowseChannelJoin}
                          onBrowseChannelCreate={handleBrowseChannelCreate}
                          onBrowseDialogOpenChange={
                            handleBrowseDialogOpenChange
                          }
                          onChannelManagementOpenChange={(open) => {
                            setIsChannelManagementOpen(open);
                            if (!open) {
                              setManagedChannelId(null);
                            }
                          }}
                          onDeleteActiveChannel={() => {
                            setIsChannelManagementOpen(false);
                            setManagedChannelId(null);
                            void goHome({ replace: true });
                          }}
                          onSelectChannel={(channelId) => {
                            void goChannel(channelId);
                          }}
                        />
                        <SendFeedbackController
                          onOpenChange={setIsSendFeedbackOpen}
                          open={isSendFeedbackOpen}
                        />
                        <LiftedPane />
                      </SidebarProvider>
                    </ConversationWorkspaceProviders>
                  </div>

                  {/* In the frame the bar rises into the band beneath the
                      cards, on the rail's motion (SHELL_SPEC.md, Decided 8). */}
                  <div
                    className={
                      shellFrame
                        ? "luca-huddle-band"
                        : "absolute inset-x-0 bottom-0 z-0 h-(--buzz-huddle-drawer-height)"
                    }
                    data-testid={shellFrame ? "shell-huddle-band" : undefined}
                  >
                    <HuddleBar
                      className="h-full"
                      enterMs={shellFrame ? SHELL_FRAME_SLIDE_MS : undefined}
                      exitMs={shellFrame ? SHELL_FRAME_SLIDE_MS : undefined}
                      onOpenThread={(channelId, messageId) => {
                        void goChannel(channelId, {
                          messageId,
                          threadRootId: messageId,
                        });
                      }}
                      onVisibilityChange={setIsHuddleDrawerOpen}
                    />
                  </div>
                </div>
              </RemindMeLaterProvider>
            </HuddleProvider>
          </QuickChatRoot>
        </AppShellProvider>
      </ChannelNavigationProvider>
    </PreventSleepProvider>
  );
}

/** The conversation workspace, and the one way projects are created in it. */
function ConversationWorkspaceProviders({
  children,
  controller,
  projectCreation,
}: {
  children: React.ReactNode;
  controller: React.ComponentProps<
    typeof ConversationWorkspaceProvider
  >["controller"];
  projectCreation: ProjectCreationEnvironment;
}) {
  return (
    <ConversationWorkspaceProvider controller={controller}>
      <ProjectCreationProvider value={projectCreation}>
        {children}
      </ProjectCreationProvider>
    </ConversationWorkspaceProvider>
  );
}
