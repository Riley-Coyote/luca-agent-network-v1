// biome-ignore format: keep compact to stay within file size limit
import * as React from "react";
import { AgentSessionDialog } from "@/features/sidebar/ui/AgentSessionDialog";
import { useCanonicalLucaPubkey } from "@/features/luca/canonicalLucaResident";
import { useRevealEngagedRailAgents } from "@/features/sidebar/lib/useRevealEngagedRailAgents";
import {
  useRailAgents,
  useRailChats,
} from "@/features/sidebar/lib/useRailHomes";
import {
  agentRailStorageKey,
  railHomesStorageKey,
} from "@/features/sidebar/lib/agentRailState";
import { useAppShell } from "@/app/AppShellContext";
import { ShellRailMarks } from "@/app/shell/ShellMarks";
import { PlaceRail } from "@/app/shell/placeRails/PlaceRail";
import type { RailPlace } from "@/app/shell/placeRails/placePicks";
import type { RailHome } from "@/features/sidebar/lib/railHomes";
import { ShellRail } from "@/features/sidebar/ui/ShellRail";
import type { AppSidebarProps } from "@/features/sidebar/ui/AppSidebar.types";

import { AddCommunityDialog } from "@/features/communities/ui/AddCommunityDialog";
import { useResidentMoteWarmup } from "@/features/luca/residents/ResidentMote";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { useStableCallback } from "@/shared/hooks/useStableReference";
import { useActiveWorkingChannelsById } from "@/features/sidebar/lib/useActiveWorkingChannelsById";
import { useSidebarScrollLock } from "@/features/sidebar/lib/useSidebarScrollLock";
import { useUnreadOverflow } from "@/features/sidebar/lib/useUnreadOverflow";
import {
  AppSidebarPinnedHeader,
  AppSidebarPrimaryMenu,
} from "@/features/sidebar/ui/AppSidebarPinnedHeader";
import { MoreUnreadButton } from "@/features/sidebar/ui/MoreUnreadButton";
import { RailGlass } from "@/features/sidebar/ui/RailGlass";
import { useManagedAgentsQuery } from "@/features/agents/hooks";
import { PENDING_NATIVE_IMPORT_PREFIX } from "@/features/onboarding/onboardingBackgroundImport";
import { cn } from "@/shared/lib/cn";
import { ChatList } from "@/features/sidebar/ui/ChatList";
import { CreateRoomProjectDialog } from "@/features/projects/ui/CreateRoomProjectDialog";
import { useRoomProjectCreation } from "@/features/projects/useRoomProjectCreation";
import type { RuntimeConnectionStatusV1 } from "@/shared/api/tauriMcp";
import { RuntimeRailSection } from "@/features/runtime-sessions/RuntimeRailSection";
import { RuntimeSessionsPanel } from "@/features/runtime-sessions/RuntimeSessionsPanel";
import {
  runtimeSessionContextScopeKey,
  stageRuntimeSessionContext,
} from "@/features/runtime-sessions/runtimeSessionHandoff";
import { runtimeConnectionKey } from "@/features/runtime-sessions/runtimeSessionModel";
import { CreateChannelDialog } from "@/features/sidebar/ui/CreateChannelDialog";
import { SidebarProfileCard } from "@/features/sidebar/ui/SidebarProfileCard";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { SidebarConnectionStatusCard } from "@/features/sidebar/ui/SidebarConnectionStatusCard";
import { SidebarRelayConnectionCard } from "@/features/sidebar/ui/SidebarRelayConnectionCard";
import {
  SidebarLoadingContent,
  useSidebarLoadingShape,
} from "@/features/sidebar/ui/sidebarLoadingSkeleton";
import { useDeferredModalOpen } from "@/shared/ui/deferredModalOpen";
import { resolveSelfDisplayName } from "@/features/profile/lib/identity";
import { isRelayUnreachableError } from "@/shared/lib/relayError";
import { SidebarBackgroundTaskCard } from "@/features/sidebar/ui/SidebarBackgroundTaskCard";
import { SidebarUpdateCard } from "@/features/settings/SidebarUpdateCard";
import { useUpdaterContext } from "@/features/settings/hooks/UpdaterProvider";
import { shouldShowSidebarUpdateCard } from "@/features/settings/sidebarUpdateCardVisibility";
import { connectionCardsOf } from "@/app/shell/shellStatus";
import { useShellStatus } from "@/app/shell/useShellStatus";
import type { ChannelVisibility } from "@/shared/api/types";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/shared/ui/sidebar";

type CreateChannelKind = "stream" | "forum";

/** The views whose place has a rail of its own (SHELL_BUILD.md WP-10). */
const RAIL_PLACES: Partial<Record<AppSidebarProps["selectedView"], RailPlace>> =
  {
    agents: "agents",
    // Brain is a place again, with its own rail (WP-38).
    brain: "brain",
    mnemos: "mnemos",
    pulse: "activity",
    artifacts: "library",
  };

export function AppSidebar({
  addCommunityPrefill,
  activeCommunity,
  channels,
  currentPubkey,
  fallbackDisplayName,
  homeBadgeCount,
  isAddCommunityOpen,
  isLoading,
  isCreatingChannel,
  isCreatingForum,
  profile,
  relayConnectionCard,
  selfPresenceStatus,
  errorMessage,
  selectedChannelId,
  selectedProjectId,
  selectedView,
  unreadChannelIds,
  communities,
  onAddCommunity,
  onAddCommunityOpenChange,
  onCreateChannel,
  onCreateForum,
  onOpenAddCommunity,
  onSendFeedback,
  onMarkChannelUnread,
  onMarkChannelRead,
  onBrowseChannels,
  onOpenDm,
  onUpdateCommunity,
  onRemoveCommunity,
  onCreateAgent,
  onSelectAgents,
  onSelectBrain,
  onSelectArtifacts,
  onSelectInbox,
  onSelectProjects: _onSelectProjects,
  onSelectPulse,
  onSelectWorkflows: _onSelectWorkflows,
  onSelectChannel,
  onSelectProject,
  onOpenSearchResult,
  searchChannels,
  searchFocusRequest,
  onSelectSettings,
  onSetPresenceStatus,
  onSetUserStatus,
  onClearUserStatus,
  onSwitchCommunity,
  selfUserStatus,
  isPresencePending,
  onNewMessage,
  isCreateChannelOpen: isCreateChannelOpenProp,
  onCreateChannelOpenChange,
}: AppSidebarProps) {
  const activeWorkingByChannelId = useActiveWorkingChannelsById();
  // The shell's frame (SHELL_SPEC.md): search, the primary menu and the
  // profile card move to the places column; the rail becomes a card.
  const frame = useShellFrameEnabled();
  const { status: updateStatus } = useUpdaterContext();
  const canShowSidebarUpdateCard = shouldShowSidebarUpdateCard(updateStatus);
  const { open: sidebarOpen, openMobile, setOpenMobile } = useSidebar();
  const isMobile = useIsMobile();
  const [selectedRuntime, setSelectedRuntime] =
    React.useState<RuntimeConnectionStatusV1 | null>(null);
  const runtimeContextScope =
    currentPubkey && activeCommunity
      ? {
          communityId: activeCommunity.id,
          ownerPubkey: currentPubkey,
          relayUrl: activeCommunity.relayUrl,
        }
      : null;
  const runtimeContextScopeKey = runtimeContextScope
    ? runtimeSessionContextScopeKey(runtimeContextScope)
    : null;
  const runtimeContextScopeRef = React.useRef(runtimeContextScope);
  const selectedRuntimeRef = React.useRef(selectedRuntime);
  const pendingRuntimeSelectionRef =
    React.useRef<RuntimeConnectionStatusV1 | null>(null);
  runtimeContextScopeRef.current = runtimeContextScope;
  selectedRuntimeRef.current = selectedRuntime;
  React.useEffect(() => {
    if (selectedView === "messages") {
      const pendingRuntime = pendingRuntimeSelectionRef.current;
      if (!pendingRuntime) return;
      pendingRuntimeSelectionRef.current = null;
      selectedRuntimeRef.current = pendingRuntime;
      setSelectedRuntime(pendingRuntime);
      return;
    }

    pendingRuntimeSelectionRef.current = null;
    selectedRuntimeRef.current = null;
    setSelectedRuntime(null);
  }, [selectedView]);
  const [isSidebarUpdateCardDismissed, setIsSidebarUpdateCardDismissed] =
    React.useState(false);
  // Under the frame the footer's cards read the one status the dots read
  // (app/shell/shellStatus.ts), so the cards, the avatar and Settings never
  // disagree; the update's dismissal lives there too.
  const shellStatus = useShellStatus();
  const showSidebarUpdateCard = frame
    ? shellStatus.updateAvailable
    : canShowSidebarUpdateCard && !isSidebarUpdateCardDismissed;
  const dismissSidebarUpdateCard = frame
    ? shellStatus.dismissUpdate
    : () => setIsSidebarUpdateCardDismissed(true);
  // Under the frame the status cards sit at the foot of the rail in every
  // place, whatever its rows are doing (WP-21, 1). A conversation list that
  // never loaded goes back to loading on each retry, and the retry clears its
  // error; until the list loads cleanly the rail remembers that it failed,
  // and the answer it failed with when the relay answered badly (the relay
  // that can't be reached has its own card, read from the connection), so
  // the card doesn't come and go with each try.
  const [listFailed, setListFailed] = React.useState(Boolean(errorMessage));
  const answeredBadly =
    errorMessage && !isRelayUnreachableError(errorMessage)
      ? errorMessage
      : undefined;
  const [heldAnswer, setHeldAnswer] = React.useState(answeredBadly);
  if (errorMessage) {
    if (!listFailed) setListFailed(true);
    if (answeredBadly !== heldAnswer) setHeldAnswer(answeredBadly);
  } else if (!isLoading && listFailed) {
    setListFailed(false);
    setHeldAnswer(undefined);
  }
  const railErrorMessage = frame ? (errorMessage ?? heldAnswer) : errorMessage;
  // Nor do the rows fall back to the loading rows on a retry once the list
  // has failed: Chats' rows read the same list, and each time they came back
  // they asked for it again, so it never stopped retrying.
  const showLoadingRows = isLoading && !(frame && listFailed);
  const connectionCards = connectionCardsOf(
    relayConnectionCard,
    railErrorMessage,
  );
  // The footer's cards used to leave while the rail was closed, so the
  // reconnecting overlay could stand in. Under the frame the overlay is
  // retired and the closed rail's card hides (and inerts) its whole content,
  // so the cards stay mounted and close and open with it, as its rows do.
  const footerCardsMounted = isMobile ? openMobile : frame || sidebarOpen;
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const [isRoomListScrolled, setIsRoomListScrolled] = React.useState(false);
  const managedAgentsQuery = useManagedAgentsQuery();
  const primaryPubkey = useCanonicalLucaPubkey();
  // The shell's rail (WP-02): Luca's sessions nest under Luca like any
  // agent's, so Luca can take a new session there too (`frame`, above).
  const [newSessionPubkey, setNewSessionPubkey] = React.useState<string | null>(
    null,
  );
  const newSessionAgent = managedAgentsQuery.data?.find(
    (agent) =>
      agent.pubkey === newSessionPubkey &&
      (frame || agent.pubkey !== primaryPubkey),
  );
  const railAgents = useRailAgents();
  useRevealEngagedRailAgents(railAgents, channels);
  useResidentMoteWarmup(railAgents.length > 0);
  const projectResidentOptions = React.useMemo(
    () =>
      [...(managedAgentsQuery.data ?? [])]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((resident) => ({
          name: resident.name,
          pubkey: resident.pubkey,
          status: resident.status.replaceAll("_", " "),
        })),
    [managedAgentsQuery.data],
  );
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => setIsRoomListScrolled(el.scrollTop > 2);
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);
  useSidebarScrollLock(scrollRef);

  React.useEffect(() => {
    const scrollElement = scrollRef.current;
    if (!scrollElement) return;

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;

      const maxScrollTop =
        scrollElement.scrollHeight - scrollElement.clientHeight;
      if (maxScrollTop <= 0) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      const atTop = scrollElement.scrollTop <= 0;
      const atBottom = scrollElement.scrollTop >= maxScrollTop - 1;
      const scrollingPastTop = event.deltaY < 0 && atTop;
      const scrollingPastBottom = event.deltaY > 0 && atBottom;

      if (scrollingPastTop || scrollingPastBottom) {
        event.preventDefault();
        event.stopPropagation();
        scrollElement.scrollTop = scrollingPastTop ? 0 : maxScrollTop;
      }
    };

    scrollElement.addEventListener("wheel", handleWheel, {
      capture: true,
      passive: false,
    });
    return () => {
      scrollElement.removeEventListener("wheel", handleWheel, {
        capture: true,
      });
    };
  }, []);

  const [createDialogKind, setCreateDialogKind] =
    React.useState<CreateChannelKind | null>(null);
  const [isCreateProjectOpen, setIsCreateProjectOpen] = React.useState(false);
  const { openNextFrame: openModalNextFrame } = useDeferredModalOpen();
  const openCreateDialog = React.useCallback(
    (kind: CreateChannelKind) => {
      setCreateDialogKind(null);
      openModalNextFrame(() => setCreateDialogKind(kind));
    },
    [openModalNextFrame],
  );

  React.useEffect(() => {
    if (!canShowSidebarUpdateCard) {
      setIsSidebarUpdateCardDismissed(false);
    }
  }, [canShowSidebarUpdateCard]);

  // Allow the create-channel dialog to be opened from outside (e.g. the
  // ⌘⇧N global shortcut in AppShell), mirroring the controlled new-DM lift.
  // When the external flag flips on, open the "stream" create dialog; the
  // close direction is reported back via `onCreateChannelOpenChange` in the
  // dialog's `onOpenChange` below.
  React.useEffect(() => {
    if (isCreateChannelOpenProp) {
      openCreateDialog("stream");
    }
  }, [isCreateChannelOpenProp, openCreateDialog]);

  const streamChannels = React.useMemo(
    () => channels.filter((channel) => channel.channelType === "stream"),
    [channels],
  );

  const {
    chatListItems,
    directMessages,
    dmChannelLabels,
    projectCatalog,
    roomProjects,
  } = useRailChats({
    channels,
    currentPubkey,
    fallbackDisplayName,
    openChannelId: selectedView === "channel" ? selectedChannelId : null,
    profileDisplayName: profile?.displayName,
    relayUrl: activeCommunity?.relayUrl,
  });
  const sidebarLoadingShape = useSidebarLoadingShape({
    activeCommunityId: activeCommunity?.id,
    currentPubkey,
    directMessages,
    dmChannelLabels,
    isLoading,
    streamChannels,
  });
  const resolvedDisplayName = resolveSelfDisplayName({
    identityDisplayName: fallbackDisplayName,
    profileDisplayName: profile?.displayName,
    pubkey: currentPubkey,
  });
  const {
    scrollToNextAbove,
    scrollToNextBelow,
    unreadAboveCount,
    unreadBelowCount,
  } = useUnreadOverflow({ scrollRef, unreadChannelIds });

  const isCreatingAny =
    createDialogKind === "stream"
      ? isCreatingChannel
      : createDialogKind === "forum"
        ? isCreatingForum
        : false;

  const handleCreateFromDialog = React.useCallback(
    async (
      input: {
        name: string;
        description?: string;
        visibility: ChannelVisibility;
        ttlSeconds?: number;
        templateId?: string;
      },
      onCreated?: (channelId: string) => void | Promise<void>,
    ) => {
      if (createDialogKind === "stream") {
        await onCreateChannel(input, onCreated);
      } else if (createDialogKind === "forum") {
        await onCreateForum(input);
      }
    },
    [createDialogKind, onCreateChannel, onCreateForum],
  );

  const handleOpenCreateChannel = React.useCallback(() => {
    if (onCreateChannelOpenChange) {
      onCreateChannelOpenChange(true);
      return;
    }

    openCreateDialog("stream");
  }, [onCreateChannelOpenChange, openCreateDialog]);

  const closeRuntimePanel = React.useCallback(() => {
    const selectedKey = selectedRuntime
      ? runtimeConnectionKey(selectedRuntime)
      : null;
    selectedRuntimeRef.current = null;
    setSelectedRuntime(null);
    if (isMobile) setOpenMobile(true);
    if (!selectedKey) return;
    window.requestAnimationFrame(() => {
      const button = [
        ...document.querySelectorAll<HTMLButtonElement>(
          "[data-runtime-connection-key]",
        ),
      ].find(
        (candidate) => candidate.dataset.runtimeConnectionKey === selectedKey,
      );
      button?.focus({ preventScroll: true });
    });
  }, [isMobile, selectedRuntime, setOpenMobile]);

  const handleNewMessageNavigation = React.useCallback(() => {
    pendingRuntimeSelectionRef.current = null;
    selectedRuntimeRef.current = null;
    setSelectedRuntime(null);
    onNewMessage();
  }, [onNewMessage]);

  const handleSelectRuntime = React.useCallback(
    (runtime: RuntimeConnectionStatusV1) => {
      if (selectedView !== "messages") {
        pendingRuntimeSelectionRef.current = runtime;
        selectedRuntimeRef.current = null;
        setSelectedRuntime(null);
        onNewMessage();
      } else {
        const key = runtimeConnectionKey(runtime);
        setSelectedRuntime((current) => {
          const next =
            current && runtimeConnectionKey(current) === key ? null : runtime;
          selectedRuntimeRef.current = next;
          return next;
        });
      }
      if (isMobile) setOpenMobile(false);
    },
    [isMobile, onNewMessage, selectedView, setOpenMobile],
  );

  // Stable handlers for the rail's memoised rows: the shell
  // hands this component fresh arrows on every render, and a row must not
  // re-render because of them.
  const selectChannelFromRail = useStableCallback((channelId: string) => {
    if (isMobile) setOpenMobile(false);
    onSelectChannel(channelId);
  });
  const selectProjectFromRail = useStableCallback(
    (projectId: string, preferredRoomId: string | null) => {
      if (isMobile) setOpenMobile(false);
      onSelectProject(projectId, preferredRoomId);
    },
  );
  const createProjectFromRail = React.useCallback(
    () => setIsCreateProjectOpen(true),
    [],
  );
  // The rail's +: the same creation a resident's project card runs.
  const createProject = useRoomProjectCreation();
  const createAgentFromRail = useStableCallback(() => onCreateAgent());
  const openingAgent = React.useRef(new Set<string>());
  const openAgentFromRail = useStableCallback((pubkey: string) => {
    if (
      pubkey.startsWith(PENDING_NATIVE_IMPORT_PREFIX) ||
      openingAgent.current.has(pubkey)
    )
      return;
    pendingRuntimeSelectionRef.current = null;
    selectedRuntimeRef.current = null;
    setSelectedRuntime(null);
    openingAgent.current.add(pubkey);
    void (async () => {
      try {
        // The relay's owner/participant key is the durable get-or-create map.
        await onOpenDm({ pubkeys: [pubkey] });
        if (isMobile) setOpenMobile(false);
      } catch {
        /* AppShell reports the error and leaves navigation intact. */
      } finally {
        openingAgent.current.delete(pubkey);
      }
    })();
  });
  const agentStorageKey = agentRailStorageKey(
    currentPubkey ?? "",
    activeCommunity?.relayUrl ?? "",
    activeCommunity?.id ?? "",
  );
  const { openBrowseChannels, openCreateChannel } = useAppShell();
  // The Chats rail's Projects ends on the room browser, on All and on
  // Archived (WP-34; Rooms' last rows before). A room outside any project
  // starts from the browser's own Create.
  const browseRoomsFromRail = useStableCallback(() =>
    openBrowseChannels(undefined, { tab: "all" }),
  );
  const browseArchivedFromRail = useStableCallback(() =>
    openBrowseChannels(undefined, { tab: "archived" }),
  );
  // The + on a home in the shell's rail starts a new session in it; anything
  // the app has no session flow for opens New conversation.
  const addToHomeFromRail = useStableCallback((home: RailHome) => {
    const managed = (pubkey: string) =>
      managedAgentsQuery.data?.find(
        (agent) => agent.pubkey.toLowerCase() === pubkey,
      );
    if (home.kind === "project" && home.project) {
      openCreateChannel(home.project.id);
      return;
    }
    const resident = home.pubkey ? managed(home.pubkey) : undefined;
    if (resident) {
      setNewSessionPubkey(resident.pubkey);
      return;
    }
    handleNewMessageNavigation();
  });
  // Under the frame the runtime sessions column retires: a connected app's
  // sessions are its card in Agents (SHELL_SPEC.md; WP-10), so nothing asks
  // for the column and it never opens.
  const runtimeColumnRuntime =
    !frame && selectedView === "messages" ? selectedRuntime : null;
  // The rail of the place you're on (NAVIGATION.md): Agents, Activity and
  // Library list their own things; Chats keeps its rail.
  const railPlace = RAIL_PLACES[selectedView] ?? null;
  const closeSheetAfterPick = useStableCallback(() => {
    if (isMobile) setOpenMobile(false);
  });

  return React.createElement(
    React.Fragment,
    null,
    // The places column is the shell's own (AppShell, ShellPlacesColumn):
    // one column for every route, Settings included (WP-17, 4).
    newSessionAgent ? (
      <AgentSessionDialog
        key={`${activeCommunity?.id}:${currentPubkey}:${newSessionAgent.pubkey}`}
        agent={newSessionAgent}
        onClose={() => setNewSessionPubkey(null)}
        onCreated={selectChannelFromRail}
      />
    ) : null,
    <Sidebar
      className="!border-r-0"
      // Full rail or nothing — the industry standard, and what Claude, ChatGPT,
      // Linear and Notion all do. An icon-only rail earns its place in apps with
      // many top-level destinations (Slack workspaces, VS Code activity bar,
      // Discord servers); Luca has five nav items and a resident list. And a
      // resident's sigil at 20px WITHOUT ITS NAME is not identifiable, which
      // defeats the point of an identity mark.
      collapsible="offcanvas"
      data-testid="app-sidebar"
      frame={frame}
      variant="sidebar"
    >
      <div
        className="relative flex min-h-0 w-(--sidebar-rail-width) flex-1 shrink flex-col overflow-hidden"
        data-testid="app-sidebar-scroll-anchor"
      >
        {frame ? null : (
          <>
            <AppSidebarPinnedHeader
              channelLabels={dmChannelLabels}
              currentPubkey={currentPubkey}
              onBrowseChannels={onBrowseChannels}
              onCreateAgent={onCreateAgent}
              onCreateChannel={handleOpenCreateChannel}
              onOpenDm={onOpenDm}
              onOpenSearchResult={onOpenSearchResult}
              onSelectChannel={onSelectChannel}
              searchChannels={searchChannels}
              searchFocusRequest={searchFocusRequest}
              suggestionChannels={channels}
            />

            {/* Search and nav are CHROME; only the rooms scroll. They used to
            scroll away with the list, which is why the rail had no stable
            division. The hairline below is not permanent furniture — it fades
            in only once content has actually passed under it, so at rest the
            rail is unbroken. That is the detail people feel and cannot name. */}
            <div
              className={cn(
                "shrink-0 px-[3px] pb-1 transition-[border-color] duration-200",
                "border-b",
                isRoomListScrolled ? "border-border/60" : "border-transparent",
              )}
            >
              <AppSidebarPrimaryMenu
                homeBadgeCount={homeBadgeCount}
                onNewMessage={handleNewMessageNavigation}
                onSelectAgents={onSelectAgents}
                onSelectBrain={onSelectBrain}
                onSelectArtifacts={onSelectArtifacts}
                onSelectInbox={onSelectInbox}
                onSelectPulse={onSelectPulse}
                onSelectSettings={onSelectSettings}
                selectedView={selectedView}
              />
            </div>
          </>
        )}

        <div
          className="relative flex min-h-0 flex-1 flex-col"
          data-testid="sidebar-channel-content"
        >
          {unreadAboveCount > 0 ? (
            <MoreUnreadButton
              count={unreadAboveCount}
              onClick={scrollToNextAbove}
              position="top"
              testId="sidebar-more-unread-above"
            />
          ) : null}

          <SidebarContent
            className="buzz-sidebar-scrollbar overscroll-none"
            ref={scrollRef}
          >
            <div
              className="flex w-full flex-col gap-1 px-[3px]"
              data-rail-glass=""
              data-testid="sidebar-scroll-content"
            >
              {/* Under the frame the rail's solid mark replaces the
                  classic web pill (SHELL_SPEC.md, "Where you are"). Apple's
                  glass belongs to the shell only: the classic layout draws
                  as it did in beta.13. */}
              {frame ? <ShellRailMarks /> : <RailGlass />}
              {showLoadingRows ? (
                <SidebarLoadingContent shape={sidebarLoadingShape} />
              ) : null}

              {!showLoadingRows ? (
                <>
                  {/* Luca navigation: loose conversations remain immediately
                      available under Rooms while projects open their contextual
                      room navigator in the main application card. */}
                  {frame && railPlace ? (
                    // Every place but Chats lists its own things (WP-10).
                    <PlaceRail
                      onPicked={closeSheetAfterPick}
                      place={railPlace}
                    />
                  ) : frame ? (
                    // The shell's rail: the connected apps are its Apps.
                    <ShellRail
                      agentStorageKey={agentStorageKey}
                      agents={railAgents}
                      items={chatListItems}
                      onAddToHome={addToHomeFromRail}
                      onBrowseArchived={browseArchivedFromRail}
                      onBrowseRooms={browseRoomsFromRail}
                      onCreateProject={createProjectFromRail}
                      onLeave={closeSheetAfterPick}
                      onNewConversation={handleNewMessageNavigation}
                      onMarkChannelRead={onMarkChannelRead}
                      onMarkChannelUnread={onMarkChannelUnread}
                      onOpenAgent={openAgentFromRail}
                      onSelectChannel={selectChannelFromRail}
                      onSelectProject={selectProjectFromRail}
                      primaryPubkey={primaryPubkey}
                      projectByChannelId={roomProjects}
                      projects={projectCatalog}
                      selectedChannelId={selectedChannelId}
                      selectedProjectId={selectedProjectId}
                      storageKey={railHomesStorageKey(
                        currentPubkey ?? "",
                        activeCommunity?.relayUrl ?? "",
                        activeCommunity?.id ?? "",
                      )}
                      unreadChannelIds={unreadChannelIds}
                      workingByChannelId={activeWorkingByChannelId}
                      key={agentStorageKey}
                    />
                  ) : (
                    <>
                      <ChatList
                        items={chatListItems}
                        onSelectChannel={selectChannelFromRail}
                        onSelectProject={selectProjectFromRail}
                        onCreateProject={createProjectFromRail}
                        onCreateAgent={createAgentFromRail}
                        onMarkChannelRead={onMarkChannelRead}
                        onMarkChannelUnread={onMarkChannelUnread}
                        projectByChannelId={roomProjects}
                        projects={projectCatalog}
                        selectedChannelId={selectedChannelId}
                        selectedProjectId={selectedProjectId}
                        unreadChannelIds={unreadChannelIds}
                        workingByChannelId={activeWorkingByChannelId}
                        agents={railAgents}
                        primaryPubkey={primaryPubkey}
                        agentStorageKey={agentStorageKey}
                        onOpenAgent={openAgentFromRail}
                        onNewSession={setNewSessionPubkey}
                      />
                      <RuntimeRailSection
                        onSelect={handleSelectRuntime}
                        selectedRuntimeKey={
                          selectedRuntime
                            ? runtimeConnectionKey(selectedRuntime)
                            : null
                        }
                      />
                    </>
                  )}
                </>
              ) : null}
            </div>
          </SidebarContent>
        </div>

        <div className="relative z-30 shrink-0" data-buzz-glass-footer-wrap>
          {unreadBelowCount > 0 ? (
            <MoreUnreadButton
              bottomClassName="bottom-full"
              count={unreadBelowCount}
              onClick={scrollToNextBelow}
              position="bottom"
              testId="sidebar-more-unread-below"
            />
          ) : null}

          <SidebarFooter>
            {/* One slot for connection state. The unreachable case and the
                answered-badly case never coexist — `useSidebarRelayConnectionCard`
                suppresses its card whenever the error is application-level —
                so they belong in the same place, wearing the same card, rather
                than one in the footer and one as loose red text halfway up the
                channel list. */}
            {railErrorMessage &&
            connectionCards.statusCard &&
            footerCardsMounted ? (
              <SidebarConnectionStatusCard
                className="mb-2"
                errorMessage={railErrorMessage}
              />
            ) : null}
            {connectionCards.relayCard && footerCardsMounted ? (
              <SidebarRelayConnectionCard
                className="mb-2"
                isConnected={relayConnectionCard.isRelayConnectionSuccess}
                isReconnectPending={relayConnectionCard.isRelayReconnectPending}
                isWaitingOnReconnectHook={
                  relayConnectionCard.isWaitingOnReconnectHook
                }
                onDismiss={relayConnectionCard.onDismissRelayConnectionCard}
                onReconnect={relayConnectionCard.onReconnectRelay}
              />
            ) : null}
            {footerCardsMounted ? (
              <SidebarBackgroundTaskCard className="mb-2" />
            ) : null}
            {showSidebarUpdateCard ? (
              <div className="mb-2">
                <SidebarUpdateCard onDismiss={dismissSidebarUpdateCard} />
              </div>
            ) : null}
            {frame ? null : (
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarProfileCard
                    activeCommunity={activeCommunity}
                    isPresencePending={isPresencePending}
                    onOpenAddCommunity={onOpenAddCommunity}
                    onOpenSettings={onSelectSettings}
                    onSendFeedback={onSendFeedback}
                    onRemoveCommunity={onRemoveCommunity}
                    onSetPresenceStatus={onSetPresenceStatus}
                    onSetUserStatus={onSetUserStatus}
                    onClearUserStatus={onClearUserStatus}
                    onSwitchCommunity={onSwitchCommunity}
                    onUpdateCommunity={onUpdateCommunity}
                    profile={profile}
                    resolvedDisplayName={resolvedDisplayName}
                    selfPresenceStatus={selfPresenceStatus}
                    selfUserStatus={selfUserStatus}
                    communities={communities}
                  />
                </SidebarMenuItem>
              </SidebarMenu>
            )}
          </SidebarFooter>
        </div>
      </div>

      <CreateChannelDialog
        channelKind={createDialogKind}
        isCreating={isCreatingAny}
        onOpenChange={(open) => {
          if (!open) {
            // If a "stream" dialog driven by the external controller is
            // closing, report it back so AppShell's open state resets.
            if (createDialogKind === "stream") {
              onCreateChannelOpenChange?.(false);
            }
            setCreateDialogKind(null);
          }
        }}
        onCreate={handleCreateFromDialog}
      />
      <CreateRoomProjectDialog
        isCreating={isCreatingChannel}
        onCreate={createProject}
        onOpenChange={setIsCreateProjectOpen}
        open={isCreateProjectOpen}
        residentOptions={projectResidentOptions}
        residentsLoading={managedAgentsQuery.isLoading}
      />

      <AddCommunityDialog
        prefill={addCommunityPrefill}
        onOpenChange={onAddCommunityOpenChange ?? (() => {})}
        onSubmit={onAddCommunity}
        open={isAddCommunityOpen ?? false}
      />
      {frame ? null : <SidebarRail />}
    </Sidebar>,
    <RuntimeSessionsPanel
      contextScopeKey={runtimeContextScopeKey}
      isMobile={isMobile}
      onClose={closeRuntimePanel}
      onOpenBrain={() => {
        selectedRuntimeRef.current = null;
        setSelectedRuntime(null);
        onSelectBrain();
      }}
      onStartContext={(context, authority) => {
        const currentScope = runtimeContextScopeRef.current;
        const currentRuntime = selectedRuntimeRef.current;
        if (
          !currentScope ||
          !currentRuntime ||
          authority.scopeKey !== runtimeSessionContextScopeKey(currentScope) ||
          authority.runtimeKey !== runtimeConnectionKey(currentRuntime)
        ) {
          return false;
        }
        const staged = stageRuntimeSessionContext(
          {
            ...currentScope,
            context,
          },
          authority.handoffGeneration,
        );
        if (!staged) return false;
        selectedRuntimeRef.current = null;
        setSelectedRuntime(null);
        onNewMessage();
        return true;
      }}
      runtime={runtimeColumnRuntime}
    />,
  );
}
