import { useConversationActivityTraces } from "@/features/messages/activity/useActivityTrace";
import { projectActivityTraceMessages } from "@/features/messages/activity/activityTraceProjection";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Hash, LogIn } from "lucide-react";
import { toast } from "sonner";
import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { managedAgentsQueryKey } from "@/features/agents/hooks";
import { listManagedAgents } from "@/shared/api/tauri";
import { useArtifactReceipts } from "@/features/artifacts/hooks";
import { ArtifactReceiptChip } from "@/features/artifacts/ui/ArtifactReceiptChip";
import { managedPresentationUiKey } from "@/features/messages/managedPresentationTypes";
import { useMediaUpload } from "@/features/messages/lib/useMediaUpload";
import { MessageComposer } from "@/features/messages/ui/MessageComposer";
import { useChatMarkAppearance } from "@/features/messages/lib/chatMarkAppearancePreference";
import type { MessageComposerSendContext } from "@/features/messages/ui/messageComposerTypes";
import { ComposerTimeoutBanner } from "@/features/moderation/ui/ComposerTimeoutBanner";
import { useTimeoutState } from "@/features/moderation/lib/timeoutStore";
import { isModerationDm } from "@/features/moderation/lib/moderationDm";
import { useRelaySelfQuery } from "@/features/moderation/hooks";
import { DropZoneOverlay } from "@/features/messages/ui/ComposerAttachments";
import {
  MessageTimeline,
  type MessageTimelineHandle,
} from "@/features/messages/ui/MessageTimeline";
import { buildDirectMessageIntro } from "@/features/channels/lib/dmParticipantDisplay";
import {
  getDmHuddleMemberPubkeys,
  hasOtherDmParticipant,
} from "@/features/channels/lib/dmHuddleMembers";
import { useComposerHeightPadding } from "@/features/messages/ui/useComposerHeightPadding";
import { observeElementBlockSize } from "@/shared/layout/observeElementBlockSize";
import { TypingIndicatorRow } from "@/features/messages/ui/TypingIndicatorRow";
import { UserProfilePanel } from "@/features/profile/ui/UserProfilePanel";
import { ChannelFindBar } from "@/features/search/ui/ChannelFindBar";
import { AgentSessionThreadPanel } from "@/features/channels/ui/AgentSessionThreadPanel";
import { ChannelManagementAuxiliaryPanel } from "@/features/channels/ui/ChannelManagementAuxiliaryPanel";
import { ConversationContextPanel } from "@/features/channels/ui/ConversationContextPanel";
import { RightAuxiliaryPane } from "@/features/channels/ui/RightAuxiliaryPane";
import { PanelPresence } from "@/shared/layout/PanelPresence";
import { getManagedPresentationTurn } from "@/features/messages/managedPresentationStore";
import { useManagedResponseSlots } from "@/features/messages/managedPresentationHooks";
import { resolveManagedPresentationRetry } from "@/features/messages/lib/managedPresentationRetry";
import { projectManagedTimelineMessages } from "@/features/messages/lib/managedTimelineProjection";
import { projectFocusedThreadTimeline } from "@/features/messages/lib/focusedThreadProjection";
import { ConversationAgentActivityStrip } from "@/features/channels/ui/ConversationAgentActivityStrip";
import { useConversationPresenceLine } from "@/features/channels/ui/ConversationPresence";
import { ConversationRoomStack } from "@/features/channels/ui/ConversationRoomStack";
import { StopAllWorkingResidents } from "@/features/channels/ui/StopAllWorkingResidents";
import type { ActivityShelfRetryTarget } from "@/features/channels/ui/conversationAgentActivityShelf";
import { useConversationPresentation } from "@/features/channels/ui/useConversationPresentation";
import {
  isCanonicalLucaDm,
  LUCA_INTRO_ROLE,
  useCanonicalLucaPubkey,
} from "@/features/luca/canonicalLucaResident";
import {
  FirstMessageGreeting,
  useFirstMessageView,
} from "@/features/messages/ui/FirstMessageView";
import { AnimatePresence } from "motion/react";
import {
  firstMeetingPresentation,
  latestFirstMeetingOffer,
} from "@/features/luca/firstMeetingChoices";
import { pendingReplyRows } from "@/features/messages/lib/pendingReplyRows";
import { isWordlessSystemNote } from "@/features/messages/lib/systemNotes";
import { usePendingReplyClock } from "@/features/messages/lib/usePendingReplyClock";
import { LucaGreetingChoicesContext } from "@/features/luca/ui/lucaGreetingChoicesContext";
import {
  ResidentStopContext,
  type ResidentStopContextValue,
} from "@/features/messages/ui/residentStopContext";
import { useResidentStopControl } from "@/features/channels/ui/useResidentStopControl";
import { HeldDeliveryNotice } from "@/features/channels/ui/HeldDeliveryNotice";
import { useHeldDeliveryNotice } from "@/features/channels/ui/useHeldDeliveryNotice";
import { isTerminalConversationActivity } from "@/features/channels/ui/conversationAgentActivityShelf";
import { normalizePubkey } from "@/shared/lib/pubkey";
import { useNativeAgentNotice } from "@/features/luca/useNativeAgentNotice";
import { useManagedPermissions } from "@/features/agents/useManagedPermissions";
import { useManagedInputs } from "@/features/capabilities/useManagedInputs";
import { ManagedInputCard } from "@/features/capabilities/ui/ManagedInputCard";
import { ManagedPermissionCard } from "@/features/agents/ui/ManagedPermissionCard";
import {
  useRoomExchangeHistory,
  useRoomExchanges,
} from "@/features/exchange/exchangeStore";
import { useExchangeTurnRefresh } from "@/features/exchange/useExchangeSync";
import { ExchangeStrip } from "@/features/exchange/ui/ExchangeStrip";
import {
  containsWelcomePersonaMention,
  WelcomeComposerBanner,
  WELCOME_COMPOSER_BANNER_DISMISS_DURATION_SECONDS,
  WELCOME_COMPOSER_BANNER_HIDE_BUFFER_MS,
  WELCOME_COMPOSER_BANNER_SUCCESS_SETTLE_MS,
  WELCOME_PERSONA_ROTATION_MS,
  type WelcomeComposerBannerState,
} from "@/features/channels/ui/WelcomeComposerBanner";
import {
  isWelcomeSetupSystemMessage,
  mentionsKnownAgent,
} from "@/features/channels/ui/ChannelPane.helpers";
import { useChannelIntro } from "@/features/channels/ui/useChannelIntro";
import type { ChannelPaneProps } from "@/features/channels/ui/ChannelPane.types";
import * as agentSessionSelection from "@/features/channels/ui/agentSessionSelection";
import { usePrepareDmSendChannel } from "@/features/channels/ui/usePrepareDmSendChannel";
import { Button } from "@/shared/ui/button";
import { buildMainTimelineEntries } from "@/features/messages/lib/threadPanel";
import { FocusedThreadBar } from "@/features/messages/ui/FocusedThreadBar";
import { useRenderScopedReactionHydration } from "@/features/messages/lib/useRenderScopedReactionHydration";
import type { TimelineMessage } from "@/features/messages/types";
import { isWelcomeExperienceChannel as isWelcomeExperience } from "@/features/onboarding/welcome";
import { KIND_SYSTEM_MESSAGE } from "@/shared/constants/kinds";
import { useIsThreadPanelOverlay } from "@/shared/hooks/use-mobile";
import { channelChrome } from "@/shared/layout/chromeLayout";
import { cn } from "@/shared/lib/cn";
import {
  useRuntimeTaskProposals,
  useRuntimeTasks,
} from "@/features/capabilities/useRuntimeTasks";
import { RuntimeTaskResultReceipts } from "@/features/capabilities/ui/RuntimeTaskResultReceipts";
import { RuntimeTaskNotices } from "@/features/capabilities/ui/RuntimeTaskNotices";
import { taskNoticeScope } from "@/features/capabilities/lib/runtimeTaskNotices";
import { useCommunities } from "@/features/communities/useCommunities";
import { RuntimeTaskProposalConfirmation } from "@/features/capabilities/ui/RuntimeTaskProposalConfirmation";
import { useConversationProjectAsks } from "@/features/projects/ui/ConversationProjectAsks";
import { useConversationEffort } from "@/features/thinking/useConversationEffort";
import { ConversationAccessPicker } from "@/features/settings/ui/ConversationAccessPicker";
import { ConversationEffortPicker } from "@/features/thinking/ui/ConversationEffortPicker";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import "@/app/shell/shell-activity.css";
/** The composer's scroll edge under the frame (conversation-shell.css): five
 *  blurs, each stronger and lower than the last, and the dim over them. */
const SCROLL_EDGE_LAYERS = (
  <>
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-dim" />
  </>
);

export const ChannelPane = React.memo(function ChannelPane({
  activeChannel,
  agentPubkeys,
  agentPubkeysPending = false,
  agentSessionAgents,
  activityAgents = agentSessionAgents,
  autoSendDraftKey = null,
  onAutoSendComplete = null,
  channelFind,
  channelManagementOpen = false,
  conversationContextOpen = false,
  requestedExchangeId = null,
  currentPubkey,
  projectContext = null,
  editTarget = null,
  fetchOlder,
  header,
  hasOlderMessages,
  historyExhausted,
  isFetchingOlder,
  followThreadById,
  isFollowingThreadById,
  isMessageUnreadById,
  isJoining = false,
  isSinglePanelView = false,
  isSending,
  isTimelineLoading,
  entranceMessageId = null,
  onEntranceMessageComplete,
  welcomeKickoffStage = null,
  welcomeKickoffSettingUp = false,
  messages,
  threadSummaries,
  firstUnreadMessageId = null,
  unreadCount = 0,
  canResetThreadPanelWidth,
  onCancelEdit,
  onCancelDirectedReply,
  onCancelThreadReply,
  onBackFromAgentSession,
  onCloseAgentSession,
  onCloseChannelManagement,
  onCloseConversationContext,
  onOpenExchange,
  onChannelManagementDeleted,
  onCloseProfilePanel,
  onCloseThread,
  onAddAgent,
  onBrowseChannels,
  onCreateChannel,
  onDelete,
  onEdit,
  onEditSave,
  onMarkUnread,
  onMarkRead,
  onRetryFailedMessage,
  onExpandThreadReplies,
  onJoinChannel,
  onOpenDm,
  onOpenMembers,
  onOpenProfilePanel,
  onBackToConversation,
  onOpenThread,
  onResetThreadPanelWidth,
  onSelectThreadReplyTarget,
  onSelectDirectedReplyTarget,
  onSendMessage,
  onSendDirectedReply,
  onSendVideoReviewComment,
  onSendThreadReply,
  onThreadPanelResizeStart,
  onTargetReached,
  onToggleReaction,
  unfollowThreadById,
  personaLookup,
  residentPersonaIdLookup,
  profiles,
  ownerProfiles,
  openThreadHeadId,
  openAgentSessionChannelId,
  openAgentSessionPubkey,
  onProfilePanelViewChange,
  onProfilePanelTabChange,
  profilePanelPubkey,
  profilePanelTab,
  profilePanelView,
  targetMessageId,
  threadHeadMessage,
  threadMessages,
  threadPanelWidthPx,
  threadReplyTargetMessage,
  directedReplyTargetMessage,
  threadUnreadCounts,
  typingPubkeys,
}: ChannelPaneProps) {
  const timelineScrollRef = React.useRef<HTMLDivElement>(null);
  const messageTimelineRef = React.useRef<MessageTimelineHandle>(null);
  const composerWrapperRef = React.useRef<HTMLDivElement>(null);
  const completedWelcomeBannerChannelIdsRef = React.useRef(new Set<string>());
  const welcomeComposerDismissTimerRef = React.useRef<number | null>(null);
  const welcomeComposerHideTimerRef = React.useRef<number | null>(null);
  const [welcomeComposerBannerState, setWelcomeComposerBannerState] =
    React.useState<WelcomeComposerBannerState>("prompt");
  const pendingManagedPermissions = useManagedPermissions();
  const pendingManagedInputs = useManagedInputs();
  const { goAgent, goChannel } = useAppNavigation();
  const prepareDmSendChannel = usePrepareDmSendChannel(
    activeChannel,
    currentPubkey,
  );
  const mainComposerMedia = useMediaUpload();
  const isNonMemberView =
    activeChannel !== null &&
    !activeChannel.isMember &&
    activeChannel.visibility === "open" &&
    !activeChannel.archivedAt;
  const hasMainComposerOverlay = !isNonMemberView;
  const activeChannelId = activeChannel?.id ?? null;
  const runtimeTasksQuery = useRuntimeTasks(activeChannelId);
  const { activeCommunity } = useCommunities();
  const noticeScope = taskNoticeScope(
    currentPubkey ?? "",
    activeCommunity?.id ?? "",
  );
  const runtimeTaskProposalsQuery = useRuntimeTaskProposals(activeChannelId);
  const projectAsks = useConversationProjectAsks(activeChannelId);
  const dragChannelIdRef = React.useRef(activeChannelId);
  React.useEffect(() => {
    if (dragChannelIdRef.current === activeChannelId) return;
    dragChannelIdRef.current = activeChannelId;
    mainComposerMedia.resetDragState();
  }, [activeChannelId, mainComposerMedia.resetDragState]);
  useNativeAgentNotice({ activeChannel, currentPubkey, messages });
  // Luca's DM is an ordinary conversation. It used to carry an arrival
  // ceremony — a collapsed sidebar, a centred stage — and now carries only
  // the fact of whose room this is.
  const lucaPubkey = useCanonicalLucaPubkey();
  const isLucaDm =
    lucaPubkey !== null &&
    isCanonicalLucaDm(activeChannel, currentPubkey, lucaPubkey);
  const activePermissionRequests = React.useMemo(
    () =>
      pendingManagedPermissions.filter(
        (pending) => pending.request.conversationId === activeChannelId,
      ),
    [activeChannelId, pendingManagedPermissions],
  );
  const activeInputRequests = pendingManagedInputs.filter(
    (pending) => pending.request.conversationId === activeChannelId,
  );
  // Live exchanges belonging to this room, plus a re-read of the relay's spent
  // count whenever a turn-tagged message lands here.
  const roomExchanges = useRoomExchanges(activeChannelId);
  const roomExchangeHistory = useRoomExchangeHistory(activeChannelId);
  // Open exchanges are ordinary resident activity and already remain available
  // in the conversation details. The composer should interrupt the owner only
  // when an exchange has paused and genuinely needs a decision.
  const exchangesNeedingDecision = React.useMemo(
    () => roomExchanges.filter((exchange) => exchange.phase === "paused"),
    [roomExchanges],
  );
  useExchangeTurnRefresh(messages);
  const activeChannelIdRef = React.useRef(activeChannelId);
  const channelPaneMountedRef = React.useRef(false);
  activeChannelIdRef.current = activeChannelId;
  React.useEffect(() => {
    channelPaneMountedRef.current = true;
    return () => {
      channelPaneMountedRef.current = false;
    };
  }, []);
  // Clear the ?autoSend search param once the auto-submit fires so
  // back-navigation cannot re-trigger the send.
  // When `onAutoSendComplete` is provided it does a surgical single-key clear
  // that preserves `?thread` and all other panel search state (required for
  // the thread-draft send path so the thread panel does not unmount before the
  // deferred setTimeout(0) submit fires). The goChannel fallback is kept for
  // callers that do not supply the prop (e.g. isolated tests / older wrappers).
  const handleAutoSubmitComplete = React.useCallback(() => {
    if (onAutoSendComplete) {
      onAutoSendComplete();
    } else if (activeChannelId) {
      void goChannel(activeChannelId, { replace: true });
    }
  }, [activeChannelId, goChannel, onAutoSendComplete]);
  const huddleMemberPubkeys = React.useMemo(
    () => getDmHuddleMemberPubkeys(activeChannel, agentPubkeys, currentPubkey),
    [activeChannel, agentPubkeys, currentPubkey],
  );
  const huddleMemberPubkeysPending =
    agentPubkeysPending && hasOtherDmParticipant(activeChannel, currentPubkey);
  const isActiveWelcomeChannel =
    activeChannel !== null && isWelcomeExperience(activeChannel);
  useComposerHeightPadding(
    timelineScrollRef,
    composerWrapperRef,
    `${activeChannelId}:${isSinglePanelView}:${hasMainComposerOverlay}`,
    "css-variable",
    40,
  );
  const clearWelcomeComposerDismissTimer = React.useCallback(() => {
    if (welcomeComposerDismissTimerRef.current !== null) {
      window.clearTimeout(welcomeComposerDismissTimerRef.current);
      welcomeComposerDismissTimerRef.current = null;
    }
    if (welcomeComposerHideTimerRef.current !== null) {
      window.clearTimeout(welcomeComposerHideTimerRef.current);
      welcomeComposerHideTimerRef.current = null;
    }
  }, []);

  React.useEffect(
    () => () => clearWelcomeComposerDismissTimer(),
    [clearWelcomeComposerDismissTimer],
  );

  React.useEffect(() => {
    clearWelcomeComposerDismissTimer();

    if (
      activeChannelId &&
      isActiveWelcomeChannel &&
      completedWelcomeBannerChannelIdsRef.current.has(activeChannelId)
    ) {
      setWelcomeComposerBannerState("hidden");
      return;
    }

    setWelcomeComposerBannerState("prompt");
  }, [
    activeChannelId,
    clearWelcomeComposerDismissTimer,
    isActiveWelcomeChannel,
  ]);

  const mainEditTarget = editTarget;

  const findLastOwnEditable = React.useCallback(
    (candidates: TimelineMessage[]): TimelineMessage | null => {
      if (!onEdit || !currentPubkey) return null;
      let best: TimelineMessage | null = null;
      for (const message of candidates) {
        if (
          message.kind === KIND_SYSTEM_MESSAGE ||
          message.pubkey !== currentPubkey ||
          message.pending
        ) {
          continue;
        }
        if (!best || message.createdAt >= best.createdAt) {
          best = message;
        }
      }
      return best;
    },
    [onEdit, currentPubkey],
  );

  const handleEditLastOwnMainMessage = React.useCallback((): boolean => {
    const target = findLastOwnEditable(messages);
    if (!target || !onEdit) return false;
    onEdit(target);
    return true;
  }, [findLastOwnEditable, messages, onEdit]);

  const timeoutState = useTimeoutState();

  // A moderation DM (1:1 with the relay identity) is read-only for the member;
  // only DMs pay for the NIP-11 `self` lookup. Fails open: no `relaySelf` →
  // ordinary DM, composer enabled.
  const relaySelfQuery = useRelaySelfQuery(activeChannel?.channelType === "dm");
  const isModerationDmChannel = isModerationDm(
    activeChannel ?? null,
    currentPubkey,
    relaySelfQuery.data,
  );

  const isComposerDisabled =
    !activeChannel?.isMember ||
    activeChannel.archivedAt !== null ||
    activeChannel.channelType === "forum" ||
    timeoutState.active ||
    isModerationDmChannel;
  const knownAgentPubkeys = React.useMemo(() => {
    const pubkeys = new Set<string>();

    for (const pubkey of agentPubkeys ?? []) {
      pubkeys.add(pubkey.toLowerCase());
    }
    for (const agent of agentSessionAgents) {
      pubkeys.add(agent.pubkey.toLowerCase());
    }
    for (const agent of activityAgents) {
      pubkeys.add(agent.pubkey.toLowerCase());
    }

    return pubkeys;
  }, [activityAgents, agentPubkeys, agentSessionAgents]);
  const capabilityResidents = React.useMemo(() => {
    const activePubkeys = new Set(
      activityAgents.map((agent) => normalizePubkey(agent.pubkey)),
    );

    return agentSessionAgents
      .filter(
        (agent) =>
          agent.agentSource === "managed" &&
          activePubkeys.has(normalizePubkey(agent.pubkey)),
      )
      .map((agent) => ({
        pubkey: normalizePubkey(agent.pubkey),
        name: agent.name,
      }));
  }, [activityAgents, agentSessionAgents]);
  const thinking = useConversationEffort({
    ownerPubkey: currentPubkey,
    conversationId: activeChannelId,
    residents: capabilityResidents,
  });
  const completeWelcomeComposerBanner = React.useCallback(() => {
    if (!activeChannelId || !isActiveWelcomeChannel) {
      return;
    }

    clearWelcomeComposerDismissTimer();
    completedWelcomeBannerChannelIdsRef.current.add(activeChannelId);
    setWelcomeComposerBannerState("complete");
    welcomeComposerDismissTimerRef.current = window.setTimeout(() => {
      setWelcomeComposerBannerState("dismissing");
      welcomeComposerDismissTimerRef.current = null;
      welcomeComposerHideTimerRef.current = window.setTimeout(
        () => {
          setWelcomeComposerBannerState("hidden");
          welcomeComposerHideTimerRef.current = null;
        },
        WELCOME_COMPOSER_BANNER_DISMISS_DURATION_SECONDS * 1000 +
          WELCOME_COMPOSER_BANNER_HIDE_BUFFER_MS,
      );
    }, WELCOME_PERSONA_ROTATION_MS + WELCOME_COMPOSER_BANNER_SUCCESS_SETTLE_MS);
  }, [
    activeChannelId,
    clearWelcomeComposerDismissTimer,
    isActiveWelcomeChannel,
  ]);
  const canDropInMainColumn =
    hasMainComposerOverlay && !isComposerDisabled && !isSinglePanelView;
  const hasTypingActivity = typingPubkeys.length > 0;
  // Unified working set for the composer bar: observer-derived turns primary,
  // bot typing fallback (both folded together by agentWorkingSignal). This is
  // what makes the bar show for an agent whose observer stream is live but
  // whose typing signal never arrives — and vice versa.
  // WP-STRIP1 · `composerWorkingBotPubkeys` and `pendingActivityByPubkey` are
  // no longer read here: they existed to feed the activity shelf, and the
  // thread's own rows have taken the whole of that job.
  const {
    agentActivityRows,
    composerWorkingBotPubkeys,
    managedActivity,
    presentationStateByPubkey,
  } = useConversationPresentation(activeChannelId);
  const stoppablePresentationActivity = React.useMemo(
    () =>
      new Map(
        [...(managedActivity ?? [])].map(([pubkey, activity]) => [
          normalizePubkey(pubkey),
          activity,
        ]),
      ),
    [managedActivity],
  );
  const heldDelivery = useHeldDeliveryNotice({
    channelId: activeChannelId,
    presentationActivity: stoppablePresentationActivity,
  });
  const handleSendMessage = React.useCallback(
    async (
      content: string,
      mentionPubkeys: string[],
      mediaTags?: string[][],
      channelId?: string | null,
      threadContext?: MessageComposerSendContext | null,
      explicitMentionPubkeys?: string[],
    ) => {
      const shouldCompleteWelcomeBanner =
        isActiveWelcomeChannel &&
        (containsWelcomePersonaMention(content) ||
          mentionsKnownAgent(mentionPubkeys, knownAgentPubkeys));

      messageTimelineRef.current?.scrollToBottomOnNextUpdate();
      // Residents run in queue mode: if a turn is live, this send waits for
      // it. Snapshot the live turns BEFORE dispatch (the send seeds its own
      // presentation) so the held-delivery notice can narrate the hold.
      if (!channelId || channelId === activeChannelId) {
        heldDelivery.recordSend();
      }
      await onSendMessage(
        content,
        mentionPubkeys,
        mediaTags,
        channelId,
        threadContext,
        explicitMentionPubkeys,
      );

      if (
        channelId &&
        channelId !== activeChannelId &&
        channelPaneMountedRef.current &&
        activeChannelIdRef.current === activeChannelId
      ) {
        await goChannel(channelId, { replace: true });
      }

      if (shouldCompleteWelcomeBanner) {
        completeWelcomeComposerBanner();
      }
    },
    [
      activeChannelId,
      completeWelcomeComposerBanner,
      goChannel,
      heldDelivery,
      isActiveWelcomeChannel,
      knownAgentPubkeys,
      onSendMessage,
    ],
  );
  const contextChangesDisabled = React.useMemo(
    () =>
      [...presentationStateByPubkey.values()].some(
        (state) => !isTerminalConversationActivity(state),
      ),
    [presentationStateByPubkey],
  );
  const composerConversationContext = React.useMemo(
    () =>
      activeChannel
        ? {
            conversationId: activeChannel.id,
            conversationName: activeChannel.name,
            project: projectContext,
            changesDisabled: contextChangesDisabled,
          }
        : null,
    [activeChannel, contextChangesDisabled, projectContext],
  );
  const managedResponseSlots = useManagedResponseSlots(activeChannelId);
  const queryClient = useQueryClient();
  const handleRetryResident = React.useCallback(
    async ({ residentPubkey, uiKey }: ActivityShelfRetryTarget) => {
      if (!activeChannelId) return;
      const retry = resolveManagedPresentationRetry({
        currentPubkey,
        messages,
        residentPubkey,
        turn: getManagedPresentationTurn(uiKey),
      });
      if (!retry) {
        toast.error("The original request is no longer available to retry.");
        return;
      }
      try {
        // A resident whose reply could not be posted may have stopped itself
        // since the list was last read. Read it fresh, so this send wakes the
        // resident instead of speaking to nobody.
        await queryClient
          .fetchQuery({
            queryKey: managedAgentsQueryKey,
            queryFn: listManagedAgents,
            staleTime: 0,
          })
          .catch(() => undefined);
        await handleSendMessage(
          retry.content,
          [retry.residentPubkey],
          retry.mediaTags,
          activeChannelId,
          undefined,
          [retry.residentPubkey],
        );
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "The resident could not be retried.",
        );
      }
    },
    [activeChannelId, currentPubkey, handleSendMessage, messages, queryClient],
  );
  const handleRetryRuntimeTaskSynthesis = React.useCallback(
    async (task: RuntimeTaskProjection) => {
      if (!activeChannelId) {
        throw new Error("The initiating conversation is unavailable.");
      }
      const provider = task.runtimeFamily === "codex" ? "Codex" : "Claude Code";
      await handleSendMessage(
        `Please synthesize the completed ${provider} task result. Use read_runtime_task_result with task_id ${task.taskId}; do not rerun the provider task.`,
        [task.residentPubkey],
        undefined,
        activeChannelId,
        undefined,
        [task.residentPubkey],
      );
    },
    [activeChannelId, handleSendMessage],
  );
  const directMessageIntro = React.useMemo(() => {
    const intro = buildDirectMessageIntro({
      channel: activeChannel,
      currentPubkey,
      profiles,
    });
    if (!intro) return null;
    // The one resident whose role the app can vouch for. Other residents and
    // people carry their name alone; nothing is invented for them.
    return isLucaDm ? { ...intro, role: LUCA_INTRO_ROLE } : intro;
  }, [activeChannel, currentPubkey, isLucaDm, profiles]);
  const handleWelcomeAddAgent = React.useCallback(() => {
    onAddAgent?.({
      beforeSend: () =>
        messageTimelineRef.current?.scrollToBottomOnNextUpdate(),
    });
  }, [onAddAgent]);
  const handleSendDirectedMessage = React.useCallback(
    async (
      content: string,
      mentionPubkeys: string[],
      mediaTags?: string[][],
      channelId?: string | null,
      threadContext?: MessageComposerSendContext | null,
      explicitMentionPubkeys?: string[],
    ) => {
      messageTimelineRef.current?.scrollToBottomOnNextUpdate();
      await onSendDirectedReply(
        content,
        mentionPubkeys,
        mediaTags,
        channelId,
        threadContext,
        explicitMentionPubkeys,
      );
    },
    [onSendDirectedReply],
  );
  const channelIntro = useChannelIntro({
    activeChannel,
    currentPubkey,
    onAddAgent,
    onBrowseChannels,
    onCreateChannel,
    onOpenMembers,
    onWelcomeAddAgent: onAddAgent ? handleWelcomeAddAgent : undefined,
  });
  // A system note the timeline has no words for is not a message: it is
  // never counted, so a new conversation (the relay's dm_created note and
  // nothing else) opens on its first-message view (systemNotes.ts).
  const visibleMessages = React.useMemo(() => {
    const welcome = isWelcomeExperience(activeChannel);
    const kept = messages.filter(
      (message) =>
        !isWordlessSystemNote(message) &&
        !(welcome && isWelcomeSetupSystemMessage(message)),
    );
    return kept.length === messages.length ? messages : kept;
  }, [activeChannel, messages]);
  // Luca's opening offer stays until the owner has said anything at all. It
  // renders inside Luca's greeting row; the pane supplies the send.
  // Kept while the messages are, so the rows' choices stay one value while
  // nothing in them changes (WP-88).
  const lucaOffer = React.useMemo(
    () =>
      isLucaDm && lucaPubkey && currentPubkey
        ? latestFirstMeetingOffer(messages, currentPubkey, lucaPubkey)
        : null,
    [currentPubkey, isLucaDm, lucaPubkey, messages],
  );
  const lucaPresentation = React.useMemo(
    () =>
      isLucaDm && lucaPubkey && currentPubkey
        ? firstMeetingPresentation(messages, currentPubkey, lucaPubkey)
        : { triggerId: null, responseIds: new Set<string>() },
    [currentPubkey, isLucaDm, lucaPubkey, messages],
  );
  // WP-STRIP1 · THE WORK HAPPENS IN THE THREAD, IN EVERY ROOM.
  //
  // The reply row itself is the indicator: the resident's mark carries the
  // state, the verb says what they are doing, and Stop sits on the row whose
  // work it stops. That used to be true only in a 1:1, and a room drew the
  // shelf as well — which is where Riley's duplicate mark came from, the same
  // state painted by two surfaces at once. The stand-down is now
  // unconditional, so there is exactly one place a working mark can render.
  //
  // The shelf keeps what has no row: terminal states that need the owner
  // (interrupted, needs attention — a resident who failed before saying
  // anything), permission cards, runtime tasks, and someone typing.
  const attentionResidentKeys = React.useMemo(() => {
    const keys = new Set<string>();
    for (const [pubkey, state] of presentationStateByPubkey ?? []) {
      if (isTerminalConversationActivity(state)) {
        keys.add(normalizePubkey(pubkey));
      }
    }
    return keys;
  }, [presentationStateByPubkey]);
  const stripPresentationState = React.useMemo(() => {
    if (!attentionResidentKeys) return presentationStateByPubkey;
    return new Map(
      [...(presentationStateByPubkey ?? [])].filter(([pubkey]) =>
        attentionResidentKeys.has(normalizePubkey(pubkey)),
      ),
    );
  }, [attentionResidentKeys, presentationStateByPubkey]);
  const stripPresentationActivity = React.useMemo(() => {
    if (!attentionResidentKeys) return managedActivity;
    return new Map(
      [...(managedActivity ?? [])].filter(([pubkey]) =>
        attentionResidentKeys.has(normalizePubkey(pubkey)),
      ),
    );
  }, [attentionResidentKeys, managedActivity]);
  // Stop for the reply row. Keyed by normalized pubkey, as the row will ask.
  const residentStop = useResidentStopControl({
    channelId: activeChannelId,
    presentationActivity: stoppablePresentationActivity,
  });
  const residentStopContext = React.useMemo<ResidentStopContextValue | null>(
    () =>
      activeChannelId
        ? {
            canStop: (pubkey) => {
              const key = normalizePubkey(pubkey);
              const activity = stoppablePresentationActivity.get(key);
              if (!activity?.uiKey) return false;
              // A seeded turn (sessionEpoch 0, no receipt) has nothing the
              // runtime can cancel — Stop in that window always failed
              // falsely. Same condition the stop control applies.
              const turn = getManagedPresentationTurn(activity.uiKey);
              if (
                !turn ||
                turn.sessionEpoch === 0 ||
                turn.dispatchReceiptId.length === 0
              ) {
                return false;
              }
              const state =
                residentStop.localStates.get(key) ??
                presentationStateByPubkey?.get(key) ??
                presentationStateByPubkey?.get(pubkey);
              // A resident still being started has no turn to cancel yet.
              if (state === "waking") return false;
              return state === undefined
                ? true
                : !isTerminalConversationActivity(state);
            },
            isStopping: (pubkey) =>
              residentStop.localStates.get(normalizePubkey(pubkey)) ===
              "stopping",
            onStop: (pubkey) => void residentStop.stopResidents([pubkey]),
          }
        : null,
    [
      activeChannelId,
      presentationStateByPubkey,
      residentStop.localStates,
      residentStop.stopResidents,
      stoppablePresentationActivity,
    ],
  );
  // The opener is an ordinary row, so its choices belong in it: the latest
  // first-meeting row Luca signed, until the owner has answered it.
  // The send a choice makes, read when it is chosen: a new send function
  // from the screen does not make the rows' choices a new value (WP-88).
  const sendChoiceRef = React.useRef(onSendMessage);
  React.useLayoutEffect(() => {
    sendChoiceRef.current = onSendMessage;
  }, [onSendMessage]);
  const lucaChoicesContext = React.useMemo(
    () => ({
      activeMessageId: lucaOffer?.messageId ?? null,
      triggerId: lucaPresentation.triggerId,
      responseIds: lucaPresentation.responseIds,
      options: lucaOffer?.options ?? [],
      onChoose: (choice: string) =>
        sendChoiceRef.current(choice, [], undefined, activeChannelId),
    }),
    [activeChannelId, lucaOffer, lucaPresentation],
  );
  // Nothing working goes to the shelf any more; the thread owns all of it.
  const stripWorkingPubkeys = React.useMemo<string[]>(() => [], []);
  // Advances only at the moments the awaiting row's own sentence changes, and
  // not at all while nobody is waiting — see `usePendingReplyClock`.
  const pendingReplyNow = usePendingReplyClock(
    managedActivity,
    managedResponseSlots,
  );
  // A reply is coming, here: one row per resident who is thinking or working
  // but has no text yet, at the tail of the conversation.
  //
  // EXACTLY ONE SURFACE OWNS THE WAIT, and it is this row, in every room.
  // It sits where the answer will appear — when text arrives it fills in
  // place and nothing jumps — so it carries the whole disclosure: what is
  // being done, then for how long, then that it is taking a while. A room
  // with three residents working simply has three of these rows, each at the
  // spot its own answer will land, which is what the shelf could never do:
  // the shelf was built for N somewhere ELSE.
  const pendingRows = React.useMemo(
    () =>
      pendingReplyRows({
        managedActivity,
        observerActivity: agentActivityRows,
        slots: managedResponseSlots,
        profiles,
        residentPersonaIdLookup,
        now: pendingReplyNow,
      }),
    [
      agentActivityRows,
      managedActivity,
      managedResponseSlots,
      pendingReplyNow,
      profiles,
      residentPersonaIdLookup,
    ],
  );
  const artifactReceiptsQuery = useArtifactReceipts(activeChannelId);
  const messageFooters = React.useMemo(() => {
    const footers: Record<string, React.ReactNode> = {};
    for (const receipt of artifactReceiptsQuery.data ?? []) {
      const key =
        receipt.finalMessageId ??
        managedPresentationUiKey(
          receipt.residentPubkey,
          receipt.dispatchReceiptId,
        );
      const current = footers[key];
      footers[key] = (
        <div className="flex flex-wrap gap-2">
          {current}
          <ArtifactReceiptChip receipt={receipt} />
        </div>
      );
    }
    if (onRetryFailedMessage) {
      for (const message of visibleMessages) {
        if (!message.sendFailed) continue;
        const current = footers[message.id];
        footers[message.id] = (
          <div className="flex flex-col gap-1.5">
            {current}
            <div
              aria-live="polite"
              className="flex items-center gap-1.5 pl-12 text-xs text-destructive/90 sm:pl-14"
              data-testid="message-send-failed"
              role="status"
            >
              <span>Not delivered</span>
              <span aria-hidden="true">·</span>
              <button
                aria-label="Try sending the message again"
                className="rounded-sm font-medium underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50"
                data-testid="retry-failed-message"
                disabled={isSending}
                onClick={() => {
                  void onRetryFailedMessage(message.id).catch(() => undefined);
                }}
                type="button"
              >
                Try again
              </button>
            </div>
          </div>
        );
      }
    }
    return footers;
  }, [
    artifactReceiptsQuery.data,
    isSending,
    onRetryFailedMessage,
    visibleMessages,
  ]);
  const activityTraces = useConversationActivityTraces(activeChannelId);
  const projectedRoomMessages = React.useMemo(() => {
    const projected = projectManagedTimelineMessages(
      visibleMessages,
      managedResponseSlots,
      profiles,
      residentPersonaIdLookup,
      "timeline",
    ).messages;
    return projectActivityTraceMessages(
      activeChannelId ?? "",
      pendingRows.length ? [...projected, ...pendingRows] : projected,
      activityTraces,
      profiles,
      residentPersonaIdLookup,
    );
  }, [
    managedResponseSlots,
    pendingRows,
    profiles,
    residentPersonaIdLookup,
    visibleMessages,
    activeChannelId,
    activityTraces,
  ]);

  // WP-STRIP1 · decision 3. Every working row carries its own Stop. "Stop all"
  // exists only when there is an "all", and it sits at the BOTTOM EDGE of the
  // group — under the last row of the last resident who is working — as the
  // quietest object in the view. The most destructive control should take the
  // most deliberate aim.
  const workingResidentKeys = React.useMemo(() => {
    const keys = new Set<string>();
    for (const [pubkey, activity] of managedActivity ?? []) {
      if (activity.settled) continue;
      if (
        activity.phase === "waking" ||
        activity.phase === "thinking" ||
        activity.phase === "working" ||
        activity.phase === "writing"
      ) {
        keys.add(normalizePubkey(pubkey));
      }
    }
    return keys;
  }, [managedActivity]);
  /** Who asks, in the ask's words everywhere it is put ("Atlas asks";
   *  SHELL_BUILD.md WP-16, Decided 2). */
  const askedBy = React.useCallback(
    (pubkey: string) => {
      const key = normalizePubkey(pubkey);
      const name = agentSessionAgents.find(
        (agent) => normalizePubkey(agent.pubkey) === key,
      )?.name;
      return name ? `${name} asks` : "Asks you";
    },
    [agentSessionAgents],
  );
  const chatMarkAppearance = useChatMarkAppearance(currentPubkey);
  const firstMessage = useFirstMessageView({
    activeChannelId,
    activityAgents,
    directMessageIntro,
    isTimelineLoading,
    messageCount: projectedRoomMessages.length,
    openThreadHeadId,
  });
  // A conversation with one other names them, under the frame, as a chat
  // with one person does; a group still names nothing ("ziggy, Luca").
  const directMessageName =
    directMessageIntro?.participants.length === 1
      ? (firstMessage.subject?.name ??
        directMessageIntro.participants[0].displayName)
      : null;
  const composerLedgeAgents = React.useMemo(() => {
    const showSphereIdentity = chatMarkAppearance.composerVisible;
    const isActive = (pubkey: string) => {
      const key = normalizePubkey(pubkey);
      const state = presentationStateByPubkey?.get(key);
      return (
        workingResidentKeys.has(key) ||
        composerWorkingBotPubkeys.some(
          (candidate) => normalizePubkey(candidate) === key,
        ) ||
        agentActivityRows.some(
          (row) => normalizePubkey(row.agentPubkey) === key,
        ) ||
        activityTraces.some(
          (trace) =>
            normalizePubkey(trace.residentPubkey) === key &&
            trace.status === "working",
        ) ||
        (state !== undefined && !isTerminalConversationActivity(state))
      );
    };
    return activityAgents
      .map((agent) => ({
        pubkey: agent.pubkey,
        name: agent.name,
        active: isActive(agent.pubkey),
        showIdentity: showSphereIdentity,
      }))
      .filter((agent) => showSphereIdentity || agent.active);
  }, [
    activityAgents,
    activityTraces,
    agentActivityRows,
    chatMarkAppearance.composerVisible,
    composerWorkingBotPubkeys,
    presentationStateByPubkey,
    workingResidentKeys,
  ]);
  const stopAllAnchorId = React.useMemo(() => {
    if (workingResidentKeys.size < 2) return null;
    for (let index = projectedRoomMessages.length - 1; index >= 0; index -= 1) {
      const message = projectedRoomMessages[index];
      const key = message?.pubkey ? normalizePubkey(message.pubkey) : "";
      if (key && workingResidentKeys.has(key)) return message.id;
    }
    return null;
  }, [projectedRoomMessages, workingResidentKeys]);
  const timelineFooters = React.useMemo(() => {
    if (!stopAllAnchorId) return messageFooters;
    const stopAll = (
      <StopAllWorkingResidents
        onStop={() => void residentStop.stopResidents([...workingResidentKeys])}
        stopping={[...workingResidentKeys].every(
          (key) => residentStop.localStates.get(key) === "stopping",
        )}
      />
    );
    return {
      ...messageFooters,
      [stopAllAnchorId]: (
        <div className="flex flex-col gap-1.5">
          {messageFooters[stopAllAnchorId]}
          {stopAll}
        </div>
      ),
    };
  }, [
    messageFooters,
    residentStop.localStates,
    residentStop.stopResidents,
    stopAllAnchorId,
    workingResidentKeys,
  ]);
  const focusedThread = React.useMemo(
    () =>
      projectFocusedThreadTimeline({
        conversationId: activeChannelId,
        activityTraces,
        focusedHeadId: openThreadHeadId,
        managedResponseSlots,
        profiles,
        residentPersonaIdLookup,
        roomMessages: visibleMessages,
        threadHeadMessage,
        threadMessages,
      }),
    [
      activeChannelId,
      activityTraces,
      managedResponseSlots,
      openThreadHeadId,
      profiles,
      residentPersonaIdLookup,
      threadHeadMessage,
      threadMessages,
      visibleMessages,
    ],
  );
  const focusedThreadHead = focusedThread.head;
  // Under the shell, landing on one exchange holds the room's waiting cards
  // (permissions, questions, a proposal) to one quiet line, so the message
  // you came to see is never under them; "Show" brings them back. A new
  // focus holds them again. They stay answerable in Activity's Needs you.
  const shellFrame = useShellFrameEnabled();
  const [pendingShownFor, setPendingShownFor] = React.useState<string | null>(
    null,
  );
  const pendingCount =
    activePermissionRequests.length +
    activeInputRequests.length +
    (runtimeTaskProposalsQuery.data?.length ?? 0);
  const holdPending =
    shellFrame &&
    focusedThreadHead !== null &&
    pendingCount > 0 &&
    pendingShownFor !== focusedThreadHead.id;
  // The agent at the top of a conversation with one agent (Nov 2): their
  // mark and what they're doing, once the conversation has begun. The
  // first-message view already holds them, and the focused view is about
  // one exchange.
  const presenceAgent = React.useMemo(() => {
    if (!shellFrame || focusedThreadHead || firstMessage.open) return null;
    const participant =
      directMessageIntro?.participants.length === 1
        ? directMessageIntro.participants[0]
        : null;
    if (!participant) return null;
    const key = normalizePubkey(participant.pubkey);
    const agent = agentSessionAgents.find(
      (each) => normalizePubkey(each.pubkey) === key,
    );
    return agent
      ? { agent, name: directMessageName ?? participant.displayName }
      : null;
  }, [
    agentSessionAgents,
    directMessageIntro,
    directMessageName,
    firstMessage.open,
    focusedThreadHead,
    shellFrame,
  ]);
  const presenceLine = useConversationPresenceLine({
    agent: presenceAgent?.agent ?? null,
    channelId: activeChannelId,
    managedActivity,
    name: presenceAgent?.name ?? "",
    observerActivity: agentActivityRows,
  });
  const presencePubkey = presenceAgent?.agent.pubkey ?? null;
  const openPresence = React.useCallback(() => {
    if (presencePubkey) goAgent(presencePubkey);
  }, [goAgent, presencePubkey]);
  const presence = React.useMemo(
    () =>
      presenceAgent && presenceLine
        ? {
            line: presenceLine,
            name: presenceAgent.name,
            onOpen: openPresence,
            pubkey: presenceAgent.agent.pubkey,
          }
        : null,
    [openPresence, presenceAgent, presenceLine],
  );
  // The room's stack above the message box (SHELL_BUILD.md WP-23): under the
  // shell it holds the asks and the work as one stack; with the flag off the
  // strip, the proposal and the receipt stand as they always have.
  const activityStrip = (
    <ConversationAgentActivityStrip
      privateConversation={activeChannel?.channelType === "dm"}
      agents={activityAgents}
      channelId={activeChannel?.id ?? null}
      idleContent={
        hasTypingActivity ? (
          <TypingIndicatorRow
            channel={activeChannel}
            className="min-w-0 flex-1 py-0 pl-[calc(0.75rem+1px)] pr-0 sm:pl-[calc(1rem+1px)]"
            currentPubkey={currentPubkey}
            profiles={profiles}
            typingPubkeys={typingPubkeys}
          />
        ) : null
      }
      onOpenResident={(pubkey) =>
        onOpenProfilePanel(pubkey, { tab: "continuity" })
      }
      onRetryResident={(target) => void handleRetryResident(target)}
      permissionLabel={
        activePermissionRequests.length > 0
          ? "Permission needed"
          : "Answer needed"
      }
      permissionContent={
        !shellFrame &&
        (activePermissionRequests.length > 0 ||
          activeInputRequests.length > 0) ? (
          <div className="grid gap-2">
            {activePermissionRequests.map((pending) => (
              <ManagedPermissionCard
                key={pending.pendingId}
                pending={pending}
                summary={askedBy(pending.request.residentPubkey)}
              />
            ))}
            {activeInputRequests.map((pending) => (
              <ManagedInputCard
                key={pending.pendingId}
                pending={pending}
                summary={askedBy(pending.request.residentPubkey)}
              />
            ))}
          </div>
        ) : null
      }
      runtimeTasks={runtimeTasksQuery.data ?? []}
      quietRuntimeTasks={shellFrame}
      sessionAgents={agentSessionAgents}
      presentationActivityByPubkey={stripPresentationActivity}
      presentationStateByPubkey={stripPresentationState}
      workingPubkeys={stripWorkingPubkeys}
    />
  );
  const runtimeTaskProposal = (
    <RuntimeTaskProposalConfirmation
      projectSourceIds={projectContext?.sourceIds ?? []}
      proposals={runtimeTaskProposalsQuery.data ?? []}
      residentNames={
        new Map(
          agentSessionAgents.map((agent) => [
            normalizePubkey(agent.pubkey),
            agent.name,
          ]),
        )
      }
    />
  );
  const runtimeTaskReceipts = shellFrame ? (
    <RuntimeTaskNotices
      key={noticeScope}
      scope={noticeScope}
      onRetrySynthesis={handleRetryRuntimeTaskSynthesis}
      tasks={runtimeTasksQuery.data ?? []}
    />
  ) : (
    <RuntimeTaskResultReceipts
      onRetrySynthesis={handleRetryRuntimeTaskSynthesis}
      tasks={runtimeTasksQuery.data ?? []}
    />
  );
  const roomAskCount =
    activePermissionRequests.length +
    activeInputRequests.length +
    (runtimeTaskProposalsQuery.data?.length ?? 0) +
    projectAsks.count;
  // Under the shell, "Jump to latest" sits above the room's stack, never
  // across it (WP-23, Decided 4): the overlay's height, for the pill.
  React.useLayoutEffect(() => {
    // A new room or layout mounts a new overlay: measure that one.
    void activeChannelId;
    void isSinglePanelView;
    const overlay = composerWrapperRef.current;
    const section = overlay?.parentElement;
    if (!shellFrame || isNonMemberView || !overlay || !section) return;
    const stop = observeElementBlockSize(overlay, (size) =>
      section.style.setProperty(
        "--luca-composer-overlay-height",
        `${Math.ceil(size)}px`,
      ),
    );
    return () => {
      stop();
      section.style.removeProperty("--luca-composer-overlay-height");
    };
  }, [activeChannelId, isNonMemberView, isSinglePanelView, shellFrame]);
  const projectedTimelineMessages = openThreadHeadId
    ? focusedThread.messages
    : projectedRoomMessages;
  const mainTimelineEntries = React.useMemo(
    () =>
      openThreadHeadId
        ? focusedThread.entries
        : buildMainTimelineEntries(
            projectedRoomMessages,
            new Set(),
            threadSummaries,
            profiles,
          ),
    [
      focusedThread.entries,
      openThreadHeadId,
      profiles,
      projectedRoomMessages,
      threadSummaries,
    ],
  );
  useRenderScopedReactionHydration({
    activeChannel,
    mainTimelineEntries,
    threadHeadMessage,
    threadMessages,
  });
  const isOverlay = useIsThreadPanelOverlay();
  const useSplitAuxiliaryPane = !isSinglePanelView && !isOverlay;
  const selectedAgent = React.useMemo(
    () =>
      agentSessionSelection.resolveSelectedAgentSession({
        agentSessionAgents,
        openAgentSessionPubkey,
        profilePanelPubkey,
        profiles,
      }),
    [agentSessionAgents, openAgentSessionPubkey, profilePanelPubkey, profiles],
  );
  const hasSplitAuxiliaryPane =
    useSplitAuxiliaryPane &&
    (channelManagementOpen ||
      conversationContextOpen ||
      Boolean(activeChannel && selectedAgent) ||
      Boolean(profilePanelPubkey));
  const wrapAux = (
    panel: React.ReactNode,
    testId: string,
    options: { key?: string } = {},
  ) =>
    useSplitAuxiliaryPane ? (
      <RightAuxiliaryPane
        canResetWidth={canResetThreadPanelWidth}
        key={options.key ?? testId}
        onResetWidth={onResetThreadPanelWidth}
        onResizeStart={onThreadPanelResizeStart}
        testId={testId}
        widthPx={threadPanelWidthPx}
      >
        {panel}
      </RightAuxiliaryPane>
    ) : (
      <React.Fragment key={options.key ?? testId}>{panel}</React.Fragment>
    );
  return (
    <LucaGreetingChoicesContext.Provider value={lucaChoicesContext}>
      <ResidentStopContext.Provider value={residentStopContext}>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden">
          {/* A side card fills the pane: the header draws nothing here, but
              under the shell's frame it still sends the conversation's
              actions up into the lip (ChannelScreenHeader, WP-04b). */}
          {isSinglePanelView ? header : null}
          {!isSinglePanelView ? (
            <section
              aria-label="Channel messages and composer"
              className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              data-first-message={firstMessage.open ? "" : undefined}
              data-first-message-column=""
              data-first-message-draining={
                firstMessage.draining ? "" : undefined
              }
              data-first-message-leaving={firstMessage.leaving ? "" : undefined}
              data-testid="channel-drop-zone"
              onDragEnter={
                canDropInMainColumn
                  ? mainComposerMedia.handleDragEnter
                  : undefined
              }
              onDragLeave={
                canDropInMainColumn
                  ? mainComposerMedia.handleDragLeave
                  : undefined
              }
              onDragOver={
                canDropInMainColumn
                  ? mainComposerMedia.handleDragOver
                  : undefined
              }
              onDrop={
                canDropInMainColumn
                  ? (event) => {
                      void mainComposerMedia.handleDrop(event);
                    }
                  : undefined
              }
            >
              {header}
              {channelFind.isOpen ? (
                <div
                  className={cn("absolute inset-x-0 z-40", channelChrome.top)}
                >
                  <ChannelFindBar
                    matchCount={channelFind.matchCount}
                    matchIndex={channelFind.activeIndex}
                    onClose={channelFind.close}
                    onNext={channelFind.goToNext}
                    onPrevious={channelFind.goToPrevious}
                    onQueryChange={channelFind.setQuery}
                    query={channelFind.query}
                  />
                </div>
              ) : null}
              {focusedThreadHead ? (
                <FocusedThreadBar
                  className={cn(
                    "relative z-40 mt-(--buzz-channel-content-top-padding,5.75rem) bg-background",
                    channelChrome.negativeMargin,
                  )}
                  authorName={focusedThreadHead.author}
                  onExit={onCloseThread}
                  own={
                    shellFrame &&
                    Boolean(currentPubkey) &&
                    normalizePubkey(focusedThreadHead.pubkey ?? "") ===
                      normalizePubkey(currentPubkey ?? "")
                  }
                  replyCount={Math.max(0, mainTimelineEntries.length - 1)}
                />
              ) : null}
              <div className="contents">
                <MessageTimeline
                  ref={messageTimelineRef}
                  channelId={activeChannel?.id}
                  // The channel intro is the top of the ROOM. In the focused view you
                  // are looking at one exchange, so showing "this is the beginning of
                  // #general" above it is simply false.
                  channelIntro={focusedThreadHead ? null : channelIntro}
                  directMessageIntro={
                    focusedThreadHead ? null : directMessageIntro
                  }
                  firstMessageOpen={firstMessage.open && !focusedThreadHead}
                  firstMessageDraining={
                    firstMessage.draining && !focusedThreadHead
                  }
                  focusedView={shellFrame && Boolean(focusedThreadHead)}
                  presence={presence}
                  scrollContainerRef={timelineScrollRef}
                  currentPubkey={currentPubkey}
                  fetchOlder={fetchOlder}
                  followThreadById={followThreadById}
                  hasComposerOverlay={hasMainComposerOverlay}
                  hasOlderMessages={hasOlderMessages}
                  historyExhausted={historyExhausted}
                  huddleMemberPubkeys={huddleMemberPubkeys}
                  huddleMemberPubkeysPending={huddleMemberPubkeysPending}
                  isFetchingOlder={isFetchingOlder}
                  isFollowingThreadById={isFollowingThreadById}
                  isMessageUnreadById={isMessageUnreadById}
                  messageFooters={timelineFooters}
                  personaLookup={personaLookup}
                  profiles={profiles}
                  ownerProfiles={ownerProfiles}
                  unfollowThreadById={unfollowThreadById}
                  emptyDescription={
                    activeChannel?.channelType === "forum"
                      ? "Open a conversation to view its history."
                      : "Messages in this conversation will appear here."
                  }
                  emptyTitle={
                    activeChannel
                      ? activeChannel.channelType === "forum"
                        ? "Forum conversations aren't supported yet"
                        : "No messages yet"
                      : "No conversation selected"
                  }
                  isLoading={isTimelineLoading}
                  entranceMessageId={entranceMessageId}
                  onEntranceMessageComplete={onEntranceMessageComplete}
                  mainEntries={mainTimelineEntries}
                  threadSummaries={threadSummaries}
                  messages={projectedTimelineMessages}
                  firstUnreadMessageId={firstUnreadMessageId}
                  exchangeEntries={roomExchangeHistory}
                  unreadCount={unreadCount}
                  onDelete={onDelete}
                  onEdit={onEdit}
                  onOpenExchange={onOpenExchange}
                  onMarkUnread={onMarkUnread}
                  onMarkRead={onMarkRead}
                  expandedThreadHeadId={openThreadHeadId}
                  onExpandThreadReplies={onExpandThreadReplies}
                  onReply={
                    activeChannel?.archivedAt
                      ? undefined
                      : openThreadHeadId
                        ? onSelectThreadReplyTarget
                        : onSelectDirectedReplyTarget
                  }
                  onToggleThread={
                    activeChannel?.archivedAt ? undefined : onOpenThread
                  }
                  channelName={activeChannel?.name}
                  channelType={activeChannel?.channelType ?? null}
                  isSendingVideoReviewComment={isSending}
                  onSendVideoReviewComment={
                    activeChannel?.archivedAt
                      ? undefined
                      : onSendVideoReviewComment
                  }
                  onTargetReached={onTargetReached}
                  onToggleReaction={onToggleReaction}
                  searchActiveMessageId={
                    channelFind.activeMatch?.messageId ?? null
                  }
                  searchMatchingMessageIds={channelFind.matchingMessageIds}
                  searchQuery={channelFind.query}
                  targetMessageId={targetMessageId}
                  splitThreadPanelOpen={false}
                  threadUnreadCounts={threadUnreadCounts}
                />
              </div>
              {isNonMemberView ? (
                <div
                  data-testid="join-banner"
                  className="flex items-center gap-3 border-t border-border/80 bg-card/50 px-5 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2 text-sm text-muted-foreground">
                    <Hash className="h-4 w-4 shrink-0" />
                    <span className="truncate">
                      Viewing{" "}
                      <span className="font-medium text-foreground">
                        #{activeChannel?.name}
                      </span>
                    </span>
                  </div>
                  {/* Under the frame the lip's Join is the one solid button
                      (WP-18, Decided 1): this one is quiet. */}
                  <Button
                    disabled={isJoining}
                    onClick={() => {
                      void onJoinChannel?.();
                    }}
                    size="sm"
                    variant={shellFrame ? "outline" : "default"}
                  >
                    <LogIn className="mr-1.5 h-4 w-4" />
                    {isJoining ? "Joining..." : "Join to participate"}
                  </Button>
                </div>
              ) : (
                <div
                  className="pointer-events-none absolute inset-x-0 bottom-0 z-40 isolate"
                  data-testid="channel-composer-overlay"
                  ref={composerWrapperRef}
                >
                  {/* The composer veil — the bottom twin of the header veil.
                      Text scrolling out beneath the composer is fully
                      covered through the overlay zone and dissolves at the
                      top edge. Sits behind every overlay child (banners,
                      cards, the composer itself) inside this isolate. */}
                  <div
                    aria-hidden="true"
                    className={cn(
                      "luca-conversation-veil-bottom absolute inset-x-0 bottom-0 -z-10 h-[calc(100%+3rem)]",
                      shellFrame && "luca-scroll-edge",
                    )}
                  >
                    {shellFrame ? SCROLL_EDGE_LAYERS : null}
                  </div>
                  <div className="pointer-events-none">
                    {exchangesNeedingDecision.length > 0 ? (
                      <div className="luca-measure pointer-events-auto mb-2 grid gap-1">
                        {exchangesNeedingDecision.map((exchange) => (
                          <ExchangeStrip
                            exchange={exchange}
                            key={exchange.record.exchangeId}
                            profiles={profiles}
                            residentPersonaIdLookup={residentPersonaIdLookup}
                          />
                        ))}
                      </div>
                    ) : null}
                    {heldDelivery.notice ? (
                      <HeldDeliveryNotice
                        notice={heldDelivery.notice}
                        onInterrupt={() => {
                          const notice = heldDelivery.notice;
                          if (notice && notice.turns.length > 0) {
                            void residentStop.stopResidents(
                              notice.turns.map((turn) => turn.residentPubkey),
                              notice.turns,
                            );
                          }
                          heldDelivery.dismiss();
                        }}
                        residentName={
                          agentSessionAgents.find((agent) =>
                            heldDelivery.notice?.residentPubkeys.includes(
                              normalizePubkey(agent.pubkey),
                            ),
                          )?.name ?? "Your resident"
                        }
                      />
                    ) : null}
                    {timeoutState.active ? (
                      <ComposerTimeoutBanner
                        expiresAtMs={timeoutState.expiresAtMs}
                      />
                    ) : isActiveWelcomeChannel ? (
                      <div className="relative">
                        {welcomeKickoffStage}
                        <WelcomeComposerBanner
                          settingUp={welcomeKickoffSettingUp}
                          state={welcomeComposerBannerState}
                        />
                      </div>
                    ) : null}
                    {shellFrame ? (
                      <ConversationRoomStack
                        askCount={roomAskCount}
                        asks={
                          <>
                            {activePermissionRequests.map((pending) => (
                              <ManagedPermissionCard
                                bare
                                key={pending.pendingId}
                                pending={pending}
                                summary={askedBy(
                                  pending.request.residentPubkey,
                                )}
                              />
                            ))}
                            {activeInputRequests.map((pending) => (
                              <ManagedInputCard
                                key={pending.pendingId}
                                pending={pending}
                                summary={askedBy(
                                  pending.request.residentPubkey,
                                )}
                              />
                            ))}
                            {runtimeTaskProposal}
                            {projectAsks.asks}
                          </>
                        }
                        held={holdPending}
                        onShow={() => {
                          if (focusedThreadHead)
                            setPendingShownFor(focusedThreadHead.id);
                        }}
                        resetKey={activeChannelId}
                      >
                        {activityStrip}
                        {runtimeTaskReceipts}
                        {projectAsks.settled}
                      </ConversationRoomStack>
                    ) : (
                      <>
                        {activityStrip}
                        {/* The overlay is pointer-events-none; every child that
                        can be touched opts back in. Without this the task
                        card renders but nothing on it can be clicked. */}
                        <div className="luca-measure pointer-events-auto">
                          {runtimeTaskProposal}
                          {projectAsks.count > 0 ? (
                            <ul className="luca-ask-list">
                              {projectAsks.asks}
                            </ul>
                          ) : null}
                        </div>
                        {runtimeTaskReceipts}
                        {projectAsks.settled}
                      </>
                    )}
                    {/* Height zero, so the composer's measured height (and
                        the timeline's padding) never changes for the name.
                        An ask above the composer takes its place. */}
                    <div className="luca-measure luca-first-message-greeting-slot">
                      <AnimatePresence key={activeChannelId ?? "none"}>
                        {firstMessage.open &&
                        firstMessage.subject &&
                        roomAskCount === 0 ? (
                          <FirstMessageGreeting
                            subject={firstMessage.subject}
                          />
                        ) : null}
                      </AnimatePresence>
                    </div>
                    <MessageComposer
                      ledgeAgents={composerLedgeAgents}
                      capabilityResidents={capabilityResidents}
                      channelId={activeChannel?.id ?? null}
                      channelName={activeChannel?.name ?? "channel"}
                      channelType={activeChannel?.channelType ?? null}
                      conversationContext={composerConversationContext}
                      containerClassName="luca-measure pointer-events-auto px-0"
                      disabled={isComposerDisabled}
                      editTarget={mainEditTarget}
                      autoSubmitDraftKey={autoSendDraftKey}
                      onAutoSubmitComplete={handleAutoSubmitComplete}
                      isSending={isSending}
                      mediaController={mainComposerMedia}
                      // Access sits after the microphone — with the composer's
                      // own controls, without displacing them — and thinking
                      // stays on the right where it has always been.
                      toolbarPostAudioActions={
                        capabilityResidents.length && !mainEditTarget ? (
                          <ConversationAccessPicker
                            residents={capabilityResidents}
                            selectedPubkey={thinking.selectedPubkey}
                            onSelectResident={thinking.selectResident}
                            disabled={isComposerDisabled}
                          />
                        ) : undefined
                      }
                      toolbarTrailingActions={
                        capabilityResidents.length && !mainEditTarget ? (
                          <div className="flex items-center gap-1">
                            <ConversationEffortPicker
                              residents={capabilityResidents}
                              selectedPubkey={thinking.selectedPubkey}
                              onSelectResident={thinking.selectResident}
                              effort={thinking.effort}
                              position={thinking.effortPosition}
                              onPositionChange={thinking.setEffortPosition}
                              onCommit={thinking.setEffort}
                              disabled={isComposerDisabled}
                            />
                          </div>
                        ) : undefined
                      }
                      onCancelEdit={onCancelEdit}
                      onCancelReply={
                        openThreadHeadId
                          ? onCancelThreadReply
                          : onCancelDirectedReply
                      }
                      onCaptureSendContext={() => {
                        const conversationEfforts =
                          thinking.captureSelections();
                        return {
                          parentEventId: openThreadHeadId
                            ? (threadReplyTargetMessage?.id ?? openThreadHeadId)
                            : null,
                          threadHeadId: openThreadHeadId ?? null,
                          replyAuthorPubkey: openThreadHeadId
                            ? (threadReplyTargetMessage?.pubkey ??
                              threadHeadMessage?.pubkey ??
                              null)
                            : null,
                          conversationEfforts,
                          onEffortSent: (eventId, residentPubkeys) =>
                            thinking.recordSent(
                              eventId,
                              conversationEfforts.filter((choice) =>
                                residentPubkeys.includes(choice.residentPubkey),
                              ),
                            ),
                        };
                      }}
                      onEditLastOwnMessage={handleEditLastOwnMainMessage}
                      onEditSave={onEditSave}
                      onPrepareSendChannel={
                        activeChannel?.channelType === "dm"
                          ? prepareDmSendChannel
                          : undefined
                      }
                      onSend={
                        openThreadHeadId
                          ? onSendThreadReply
                          : directedReplyTargetMessage
                            ? handleSendDirectedMessage
                            : handleSendMessage
                      }
                      profiles={profiles}
                      replyTarget={
                        openThreadHeadId
                          ? threadReplyTargetMessage
                          : directedReplyTargetMessage
                      }
                      // Only the gates announce themselves here. An open
                      // channel names nothing: the header already says where
                      // you are, and naming the room again turned a group DM
                      // into "Message ziggy, Luca". Undefined hands the
                      // composer its own one string for every conversation.
                      placeholder={
                        timeoutState.active
                          ? "You're timed out by community moderators."
                          : isModerationDmChannel
                            ? "This channel is read-only."
                            : activeChannel?.archivedAt
                              ? "Archived channels are read-only."
                              : activeChannel?.channelType === "forum"
                                ? "Forum posting is not wired in this pass."
                                : activeChannel
                                  ? isLucaDm
                                    ? "Message Luca…"
                                    : shellFrame && directMessageName
                                      ? `Message ${directMessageName}…`
                                      : undefined
                                  : "Select a channel"
                      }
                      showTopBorder={false}
                      typingParentEventId={
                        openThreadHeadId
                          ? (threadReplyTargetMessage?.id ?? openThreadHeadId)
                          : (directedReplyTargetMessage?.id ?? null)
                      }
                      typingRootEventId={openThreadHeadId ?? null}
                    />
                  </div>
                </div>
              )}
              {canDropInMainColumn && mainComposerMedia.isDragOver ? (
                <DropZoneOverlay className="z-30 rounded-none" />
              ) : null}
            </section>
          ) : null}

          <PanelPresence
            onClose={
              channelManagementOpen
                ? onCloseChannelManagement
                : conversationContextOpen
                  ? onCloseConversationContext
                  : activeChannel && selectedAgent
                    ? onCloseAgentSession
                    : onCloseProfilePanel
            }
          >
            {channelManagementOpen && activeChannel ? (
              <ChannelManagementAuxiliaryPanel
                activeChannel={activeChannel}
                canResetThreadPanelWidth={canResetThreadPanelWidth}
                currentPubkey={currentPubkey}
                isSinglePanelView={isSinglePanelView}
                key="channel-management-panel"
                onChannelManagementDeleted={onChannelManagementDeleted}
                onCloseChannelManagement={onCloseChannelManagement}
                onResetThreadPanelWidth={onResetThreadPanelWidth}
                onThreadPanelResizeStart={onThreadPanelResizeStart}
                threadPanelWidthPx={threadPanelWidthPx}
                useSplitAuxiliaryPane={useSplitAuxiliaryPane}
                transparentChrome={hasSplitAuxiliaryPane}
              />
            ) : conversationContextOpen && activeChannel ? (
              (() => {
                const panel = (
                  <ConversationContextPanel
                    agents={agentSessionAgents}
                    canResetWidth={canResetThreadPanelWidth}
                    channel={activeChannel}
                    currentPubkey={currentPubkey}
                    isSinglePanelView={
                      useSplitAuxiliaryPane ? false : isSinglePanelView
                    }
                    layout={useSplitAuxiliaryPane ? "split" : "standalone"}
                    messages={visibleMessages}
                    onClose={onCloseConversationContext ?? (() => undefined)}
                    onManageParticipants={onOpenMembers ?? (() => undefined)}
                    onOpenResident={(pubkey) =>
                      onOpenProfilePanel(pubkey, { tab: "continuity" })
                    }
                    onResetWidth={onResetThreadPanelWidth}
                    onResizeStart={onThreadPanelResizeStart}
                    profiles={profiles}
                    requestedExchangeId={requestedExchangeId}
                    transparentChrome={useSplitAuxiliaryPane}
                    widthPx={threadPanelWidthPx}
                  />
                );
                return wrapAux(panel, "conversation-context-panel-shell");
              })()
            ) : activeChannel && selectedAgent ? (
              (() => {
                // When the panel was opened from a different channel than the
                // currently active one, re-scope it to the active channel so
                // that both the content/header AND channel-backed actions (e.g.
                // Stop current turn) operate on the same channel object.
                const effectiveAgentSessionChannelId =
                  openAgentSessionChannelId &&
                  activeChannel.id !== openAgentSessionChannelId
                    ? activeChannelId
                    : openAgentSessionChannelId;
                const panel = (
                  <AgentSessionThreadPanel
                    agent={selectedAgent}
                    canInterruptTurn={selectedAgent.canInterruptTurn}
                    channel={
                      effectiveAgentSessionChannelId
                        ? effectiveAgentSessionChannelId === activeChannel.id
                          ? activeChannel
                          : null
                        : agentSessionSelection.isAgentInActivityList({
                              activityAgents,
                              selectedAgent,
                            })
                          ? activeChannel
                          : null
                    }
                    channelId={effectiveAgentSessionChannelId}
                    isSinglePanelView={
                      useSplitAuxiliaryPane ? false : isSinglePanelView
                    }
                    layout={useSplitAuxiliaryPane ? "split" : "standalone"}
                    transparentChrome={useSplitAuxiliaryPane}
                    profiles={profiles}
                    onBack={onBackFromAgentSession}
                    onClose={onCloseAgentSession}
                    widthPx={threadPanelWidthPx}
                  />
                );
                return wrapAux(panel, "agent-session-thread-panel");
              })()
            ) : profilePanelPubkey ? (
              (() => {
                const panel = (
                  <UserProfilePanel
                    currentPubkey={currentPubkey}
                    callerChannelId={activeChannelId}
                    isSinglePanelView={
                      useSplitAuxiliaryPane ? false : isSinglePanelView
                    }
                    layout={useSplitAuxiliaryPane ? "split" : "standalone"}
                    transparentChrome={useSplitAuxiliaryPane}
                    onClose={onCloseProfilePanel}
                    onBackToConversation={onBackToConversation}
                    onOpenDm={onOpenDm}
                    onOpenProfile={onOpenProfilePanel}
                    onTabChange={onProfilePanelTabChange}
                    onViewChange={onProfilePanelViewChange}
                    pubkey={profilePanelPubkey}
                    splitPaneClamp
                    tab={profilePanelTab}
                    view={profilePanelView}
                    widthPx={threadPanelWidthPx}
                  />
                );
                return wrapAux(panel, "user-profile-panel");
              })()
            ) : null}
          </PanelPresence>
        </div>
      </ResidentStopContext.Provider>
    </LucaGreetingChoicesContext.Provider>
  );
});
