import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { X } from "lucide-react";

import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import {
  acpRuntimesQueryKey,
  managedAgentsQueryKey,
  personasQueryKey,
  relayAgentsQueryKey,
  useAcpRuntimesQuery,
  useManagedAgentsQuery,
  useStartManagedAgentMutation,
} from "@/features/agents/hooks";
import {
  isManagedAgentActive,
  startManagedAgentWithRules,
} from "@/features/agents/lib/managedAgentControlActions";
import {
  useOpenDmMutation,
  useUpsertCachedChannel,
} from "@/features/channels/hooks";
import {
  buildDirectRuntimeResidentInput,
  directRuntimeContactMatches,
  directRuntimeResidentRecipient,
  getUnmaterializedDirectRuntimeContacts,
  type DirectRuntimeContactOption,
} from "@/features/messages/lib/directRuntimeContacts";
import { createLucaResident } from "@/features/luca/residents/api";
import { lucaResidentsQueryKey } from "@/features/luca/residents/hooks";
import { useCommunities } from "@/features/communities/useCommunities";
import {
  clearRuntimeSessionContext,
  runtimeSessionContextMatchesScope,
  useRuntimeSessionContextHandoff,
} from "@/features/runtime-sessions/runtimeSessionHandoff";
import { buildRuntimeSessionContextEnvelope } from "@/features/runtime-sessions/runtimeSessionModel";
import { attachConnectedRuntimeSession } from "@/shared/api/tauriRuntimeSessions";
import { setPersonaActive } from "@/shared/api/tauriPersonas";
import type { Channel } from "@/shared/api/types";
import { useSendMessageMutation } from "@/features/messages/hooks";
import { getKeyboardSearchSelection } from "@/features/profile/lib/userCandidateSearch";
import { SelectedRecipientChip } from "@/features/profile/ui/SelectedRecipientChip";
import { useIdentityQuery } from "@/shared/api/hooks";
import { normalizePubkey } from "@/shared/lib/pubkey";
import { Popover, PopoverAnchor, PopoverContent } from "@/shared/ui/popover";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { Skeleton } from "@/shared/ui/skeleton";

import { MessageComposer } from "./MessageComposer";
import { DirectRuntimeContactRow } from "./DirectRuntimeContactRow";
import { NewMessageResultRow } from "./NewMessageResultRow";
import type { MessageComposerSendContext } from "./messageComposerTypes";
import {
  formatRecipientName,
  useNewMessageRecipients,
} from "./useNewMessageRecipients";

/**
 * Conversation-shaped compose surface for starting a direct message. The
 * normal chat header becomes an inline "To:" field, while recipient discovery
 * lives in an attached popover instead of taking over the message area.
 */
export function NewMessageScreen() {
  const routeSearch = useSearch({ strict: false } as never) as {
    runtime?: string;
    skillId?: string;
  };
  const queryClient = useQueryClient();
  const identityQuery = useIdentityQuery();
  const currentPubkey = identityQuery.data?.pubkey;
  const communities = useCommunities();
  const pendingRuntimeContext = useRuntimeSessionContextHandoff();
  const runtimeContextScope = React.useMemo(
    () =>
      currentPubkey && communities.activeCommunity
        ? {
            communityId: communities.activeCommunity.id,
            ownerPubkey: currentPubkey,
            relayUrl: communities.activeCommunity.relayUrl,
          }
        : null,
    [communities.activeCommunity, currentPubkey],
  );
  const runtimeContext =
    pendingRuntimeContext &&
    runtimeContextScope &&
    runtimeSessionContextMatchesScope(
      pendingRuntimeContext,
      runtimeContextScope,
    )
      ? pendingRuntimeContext.context
      : null;
  const runtimeContextEnvelope = React.useMemo(
    () =>
      runtimeContext
        ? buildRuntimeSessionContextEnvelope(runtimeContext)
        : null,
    [runtimeContext],
  );
  const runtimesQuery = useAcpRuntimesQuery();
  const managedAgentsQuery = useManagedAgentsQuery();
  const managedResidentPubkeys = React.useMemo(
    () =>
      new Set(
        (managedAgentsQuery.data ?? []).map((agent) =>
          normalizePubkey(agent.pubkey),
        ),
      ),
    [managedAgentsQuery.data],
  );
  const startManagedAgentMutation = useStartManagedAgentMutation();
  const openDmMutation = useOpenDmMutation();
  const upsertCachedChannel = useUpsertCachedChannel();
  const sendMessageMutation = useSendMessageMutation(
    null,
    identityQuery.data,
    managedResidentPubkeys,
  );
  const { goChannel, goSettings } = useAppNavigation();

  const [isRecipientPickerOpen, setIsRecipientPickerOpen] =
    React.useState(true);
  const [highlightedRecipientPubkey, setHighlightedRecipientPubkey] =
    React.useState<string | null>(null);
  const [inspectedRecipientPubkey, setInspectedRecipientPubkey] =
    React.useState<string | null>(null);
  const [submitErrorMessage, setSubmitErrorMessage] = React.useState<
    string | null
  >(null);
  const [isPreparingMentionSend, setIsPreparingMentionSend] =
    React.useState(false);
  const [creatingDirectRuntimeId, setCreatingDirectRuntimeId] = React.useState<
    string | null
  >(null);
  const [directRuntimeErrorMessage, setDirectRuntimeErrorMessage] =
    React.useState<string | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const toFieldRef = React.useRef<HTMLDivElement>(null);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const shellFrame = useShellFrameEnabled();
  const resultsMaxHeight = useRecipientListRoom(
    shellFrame,
    toFieldRef,
    bodyRef,
  );
  const preparedDirectMessageRef = React.useRef<Channel | null>(null);
  const startedForFirstUseRef = React.useRef(new Set<string>());
  const appliedRuntimeFilterRef = React.useRef(false);
  const isMountedRef = React.useRef(false);
  const isPending =
    isPreparingMentionSend ||
    creatingDirectRuntimeId !== null ||
    openDmMutation.isPending ||
    startManagedAgentMutation.isPending ||
    sendMessageMutation.isPending;

  const {
    deferredSearchQuery,
    handleDirectoryScroll,
    hasReachedRecipientLimit,
    isDirectoryLoading,
    ownerProfiles,
    removeUser,
    searchError,
    searchQuery,
    searchResults,
    selectUser,
    selectedUsers,
    setSearchQuery,
  } = useNewMessageRecipients({ active: true, currentPubkey });

  const isSearchTransitionPending = searchQuery.trim() !== deferredSearchQuery;
  const visibleSearchResults =
    isSearchTransitionPending || isDirectoryLoading ? [] : searchResults;
  const directRuntimeContacts = React.useMemo(() => {
    if (!runtimesQuery.isFetched) return [];
    return getUnmaterializedDirectRuntimeContacts({
      managedAgents: managedAgentsQuery.data ?? [],
      runtimes: runtimesQuery.data ?? [],
    }).filter((contact) =>
      directRuntimeContactMatches(contact, deferredSearchQuery),
    );
  }, [
    deferredSearchQuery,
    managedAgentsQuery.data,
    runtimesQuery.data,
    runtimesQuery.isFetched,
  ]);
  const showRecipientPicker = isRecipientPickerOpen && !isPending;
  const orderedSearchResults = React.useMemo(
    () => [
      ...visibleSearchResults.filter((user) => user.isAgent),
      ...visibleSearchResults.filter((user) => !user.isAgent),
    ],
    [visibleSearchResults],
  );
  const residentSearchResults = React.useMemo(
    () => orderedSearchResults.filter((user) => user.isAgent),
    [orderedSearchResults],
  );
  const peopleSearchResults = React.useMemo(
    () => orderedSearchResults.filter((user) => !user.isAgent),
    [orderedSearchResults],
  );
  const highlightedRecipientIndex = React.useMemo(() => {
    if (!showRecipientPicker || orderedSearchResults.length === 0) {
      return -1;
    }

    if (highlightedRecipientPubkey === null) {
      return 0;
    }

    return orderedSearchResults.findIndex(
      (user) => user.pubkey === highlightedRecipientPubkey,
    );
  }, [highlightedRecipientPubkey, orderedSearchResults, showRecipientPicker]);
  const highlightedRecipient =
    highlightedRecipientIndex < 0
      ? null
      : (orderedSearchResults[highlightedRecipientIndex] ?? null);

  React.useEffect(() => {
    if (appliedRuntimeFilterRef.current || !routeSearch.runtime) return;
    appliedRuntimeFilterRef.current = true;
    setSearchQuery(runtimeSearchLabel(routeSearch.runtime));
  }, [routeSearch.runtime, setSearchQuery]);

  React.useEffect(() => {
    if (
      highlightedRecipientPubkey &&
      !isSearchTransitionPending &&
      highlightedRecipientIndex < 0
    ) {
      setHighlightedRecipientPubkey(null);
    }
  }, [
    highlightedRecipientIndex,
    highlightedRecipientPubkey,
    isSearchTransitionPending,
  ]);

  React.useEffect(() => {
    if (!highlightedRecipient || !showRecipientPicker) {
      return;
    }

    document
      .getElementById(`new-dm-option-${highlightedRecipient.pubkey}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlightedRecipient, showRecipientPicker]);

  React.useEffect(() => {
    isMountedRef.current = true;
    // The shell is usable before this route mounts. Keep any focus the owner
    // has already placed elsewhere instead of redirecting their next keystroke.
    const focused = document.activeElement;
    if (!focused || focused === document.body) {
      searchInputRef.current?.focus({ preventScroll: true });
    }

    return () => {
      isMountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    if (!pendingRuntimeContext || !runtimeContextScope) return;
    if (
      !runtimeSessionContextMatchesScope(
        pendingRuntimeContext,
        runtimeContextScope,
      )
    ) {
      clearRuntimeSessionContext(pendingRuntimeContext.context.sessionId);
    }
  }, [pendingRuntimeContext, runtimeContextScope]);

  const handleRemoveUser = React.useCallback(
    (pubkey: string) => {
      preparedDirectMessageRef.current = null;
      setInspectedRecipientPubkey((current) =>
        current === pubkey ? null : current,
      );
      removeUser(pubkey);
    },
    [removeUser],
  );

  const handleSelectUser = React.useCallback(
    (user: Parameters<typeof selectUser>[0]) => {
      preparedDirectMessageRef.current = null;
      selectUser(user);
      setHighlightedRecipientPubkey(null);
      setSubmitErrorMessage(null);
      setIsRecipientPickerOpen(true);
      searchInputRef.current?.focus({ preventScroll: true });
    },
    [selectUser],
  );

  const handleResultSelect = React.useCallback(
    (user: Parameters<typeof selectUser>[0]) => {
      const isSelected = selectedUsers.some(
        (selectedUser) => selectedUser.pubkey === user.pubkey,
      );
      if (isSelected) {
        setSearchQuery("");
        setHighlightedRecipientPubkey(null);
        setSubmitErrorMessage(null);
        setIsRecipientPickerOpen(true);
        searchInputRef.current?.focus({ preventScroll: true });
        return;
      }

      handleSelectUser(user);
    },
    [handleSelectUser, selectedUsers, setSearchQuery],
  );

  const handleDirectRuntimeSelect = React.useCallback(
    async (contact: DirectRuntimeContactOption) => {
      if (contact.readiness !== "ready") {
        void goSettings("agents");
        return;
      }

      setCreatingDirectRuntimeId(contact.runtimeId);
      setDirectRuntimeErrorMessage(null);
      try {
        await setPersonaActive(contact.personaId, true);
        const created = await createLucaResident(
          buildDirectRuntimeResidentInput(contact),
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: personasQueryKey }),
          queryClient.invalidateQueries({ queryKey: managedAgentsQueryKey }),
          queryClient.invalidateQueries({ queryKey: relayAgentsQueryKey }),
          queryClient.invalidateQueries({ queryKey: lucaResidentsQueryKey }),
        ]);
        if (created.spawnError) {
          throw new Error(
            `${contact.displayName} was created but could not start: ${created.spawnError}`,
          );
        }
        handleResultSelect(
          directRuntimeResidentRecipient({
            avatarUrl: contact.runtime?.avatarUrl || null,
            displayName: created.resident.displayName,
            ownerPubkey: currentPubkey,
            residentPubkey: created.resident.residentPubkey,
          }),
        );
      } catch (error) {
        setDirectRuntimeErrorMessage(
          error instanceof Error
            ? error.message
            : `Failed to prepare ${contact.displayName}.`,
        );
        void queryClient.invalidateQueries({ queryKey: acpRuntimesQueryKey });
      } finally {
        setCreatingDirectRuntimeId(null);
      }
    },
    [currentPubkey, goSettings, handleResultSelect, queryClient],
  );

  const ensureSelectedAgentsRunning = React.useCallback(
    async (requestedPubkeys: readonly string[]) => {
      const requested = new Set(requestedPubkeys.map(normalizePubkey));
      const stoppedAgents = (managedAgentsQuery.data ?? []).filter(
        (agent) =>
          requested.has(normalizePubkey(agent.pubkey)) &&
          !isManagedAgentActive(agent) &&
          !startedForFirstUseRef.current.has(normalizePubkey(agent.pubkey)),
      );

      for (const agent of stoppedAgents) {
        await startManagedAgentWithRules({
          agent,
          startManagedAgent: startManagedAgentMutation.mutateAsync,
        });
        startedForFirstUseRef.current.add(normalizePubkey(agent.pubkey));
      }
    },
    [managedAgentsQuery.data, startManagedAgentMutation.mutateAsync],
  );

  const openDirectMessage = React.useCallback(
    async (additionalParticipantPubkeys: string[] = []) => {
      const requestedPubkeys = [
        ...new Set(
          [
            ...selectedUsers.map((user) => user.pubkey),
            ...additionalParticipantPubkeys,
          ].map(normalizePubkey),
        ),
      ].filter(Boolean);
      const preparedDirectMessage = preparedDirectMessageRef.current;
      const currentNormalizedPubkey = currentPubkey
        ? normalizePubkey(currentPubkey)
        : null;
      const preparedParticipantPubkeys = new Set(
        (preparedDirectMessage?.participantPubkeys ?? [])
          .map(normalizePubkey)
          .filter((pubkey) => pubkey !== currentNormalizedPubkey),
      );
      if (
        preparedDirectMessage &&
        preparedParticipantPubkeys.size === requestedPubkeys.length &&
        requestedPubkeys.every((pubkey) =>
          preparedParticipantPubkeys.has(pubkey),
        )
      ) {
        try {
          await ensureSelectedAgentsRunning(requestedPubkeys);
          return preparedDirectMessage;
        } catch (error) {
          setSubmitErrorMessage(
            error instanceof Error
              ? error.message
              : "Failed to start the selected agent.",
          );
          return null;
        }
      }

      if (
        openDmMutation.isPending ||
        sendMessageMutation.isPending ||
        requestedPubkeys.length === 0
      ) {
        return null;
      }

      setSubmitErrorMessage(null);

      try {
        const directMessage = await openDmMutation.mutateAsync({
          pubkeys: requestedPubkeys,
        });
        preparedDirectMessageRef.current = directMessage;
        await ensureSelectedAgentsRunning(requestedPubkeys);
        return directMessage;
      } catch (error) {
        setSubmitErrorMessage(
          error instanceof Error
            ? error.message
            : "Failed to open direct message.",
        );
        return null;
      }
    },
    [
      currentPubkey,
      ensureSelectedAgentsRunning,
      openDmMutation.isPending,
      openDmMutation.mutateAsync,
      selectedUsers,
      sendMessageMutation.isPending,
    ],
  );

  const prepareSendChannel = React.useCallback(
    async (additionalParticipantPubkeys: string[] = []) => {
      const directMessage = await openDirectMessage(
        additionalParticipantPubkeys,
      );
      return directMessage?.id ?? null;
    },
    [openDirectMessage],
  );

  const sendFirstMessage = React.useCallback(
    async (
      content: string,
      mentionPubkeys: string[],
      mediaTags?: string[][],
      targetChannelId?: string | null,
      threadContext?: MessageComposerSendContext | null,
      explicitMentionPubkeys?: string[],
    ) => {
      const preparedDirectMessage = preparedDirectMessageRef.current;
      const directMessage =
        targetChannelId && preparedDirectMessage?.id === targetChannelId
          ? preparedDirectMessage
          : await openDirectMessage();
      if (!directMessage) {
        throw new Error(
          submitErrorMessage ?? "Choose at least one recipient first.",
        );
      }

      if (!isMountedRef.current) {
        return;
      }

      try {
        if (runtimeContext) {
          await attachConnectedRuntimeSession(directMessage.id, {
            runtimeId: runtimeContext.runtimeId,
            sessionId: runtimeContext.sessionId,
          });
        }
        const outboundContent = runtimeContextEnvelope
          ? `${runtimeContextEnvelope}\n\n---\n\nYour message:\n${content}`
          : content;
        await sendMessageMutation.mutateAsync({
          targetChannel: directMessage,
          content: outboundContent,
          mentionPubkeys,
          explicitMentionPubkeys,
          mediaTags,
          onAccepted: threadContext?.onAccepted,
        });
      } catch (error) {
        preparedDirectMessageRef.current = null;
        const message =
          error instanceof Error ? error.message : "Failed to send message.";
        setSubmitErrorMessage(message);
        throw error;
      }

      if (runtimeContext) {
        clearRuntimeSessionContext(runtimeContext.sessionId);
      }
      if (!isMountedRef.current) {
        return;
      }
      await upsertCachedChannel(directMessage);
      if (!isMountedRef.current) {
        return;
      }
      await goChannel(directMessage.id, { replace: true });
    },
    [
      goChannel,
      openDirectMessage,
      runtimeContext,
      runtimeContextEnvelope,
      sendMessageMutation,
      submitErrorMessage,
      upsertCachedChannel,
    ],
  );

  const composerPlaceholder =
    selectedUsers.length === 0
      ? "Choose a recipient to start a message"
      : selectedUsers.length === 1
        ? `Message ${formatRecipientName(selectedUsers[0])}`
        : `Message ${selectedUsers.length} people`;

  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="new-message-page"
    >
      <header
        className={
          shellFrame
            ? "relative z-40 shrink-0 cursor-default select-none py-2"
            : "relative z-40 shrink-0 cursor-default select-none border-b border-border/35 bg-background/80 px-5 py-2 backdrop-blur-md supports-backdrop-filter:bg-background/70 dark:bg-background/70 dark:backdrop-blur-xl dark:supports-backdrop-filter:bg-background/55"
        }
        data-testid="new-message-header"
        data-tauri-drag-region
      >
        {/* Under the frame "To:" sits on the reading column, at the message
            box's own left edge (the composer pads the column by 20), with no
            band or border (WP-19). */}
        <div
          className={
            shellFrame
              ? "luca-measure flex min-h-9 min-w-0 items-center px-5"
              : "flex min-h-9 min-w-0 items-center"
          }
        >
          <Popover
            onOpenChange={(open) => {
              setIsRecipientPickerOpen(
                open || inspectedRecipientPubkey !== null,
              );
            }}
            open={showRecipientPicker}
          >
            <PopoverAnchor asChild>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: clicking anywhere in the recipient field focuses its input */}
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: the nested combobox is the keyboard-accessible focus target */}
              <div
                className={
                  shellFrame
                    ? "group/to-field -mx-2 flex min-h-9 min-w-0 flex-1 cursor-text flex-wrap items-center gap-1.5 px-2 py-1"
                    : "group/to-field -mx-2 flex min-h-9 min-w-0 flex-1 cursor-text flex-wrap items-center gap-1.5 rounded-md border border-transparent px-2 py-1 transition-colors duration-150 ease-out focus-within:border-foreground/20 focus-within:bg-muted/15"
                }
                data-testid="new-message-to-field"
                onClick={() => {
                  setIsRecipientPickerOpen(true);
                  searchInputRef.current?.focus({ preventScroll: true });
                }}
                ref={toFieldRef}
              >
                <span className="shrink-0 text-base font-semibold tracking-tight">
                  To:
                </span>
                {selectedUsers.map((user) => (
                  <SelectedRecipientChip
                    disabled={isPending}
                    inspectionOpen={inspectedRecipientPubkey === user.pubkey}
                    key={user.pubkey}
                    label={formatRecipientName(user)}
                    onInspectionOpenChange={(inspectionOpen) => {
                      setInspectedRecipientPubkey(
                        inspectionOpen ? user.pubkey : null,
                      );
                    }}
                    onRemove={() => handleRemoveUser(user.pubkey)}
                    testIds={{
                      chip: `new-dm-selected-${user.pubkey}`,
                      keyPopover: `new-dm-selected-key-popover-${user.pubkey}`,
                      name: `new-dm-recipient-name-${user.pubkey}`,
                      pubkey: `new-dm-selected-pubkey-${user.pubkey}`,
                    }}
                    user={user}
                  />
                ))}
                <input
                  aria-activedescendant={
                    highlightedRecipient
                      ? `new-dm-option-${highlightedRecipient.pubkey}`
                      : undefined
                  }
                  aria-controls="new-dm-results"
                  aria-expanded={showRecipientPicker}
                  aria-label="To"
                  autoComplete="off"
                  autoCorrect="off"
                  className="h-7 min-w-32 flex-1 bg-transparent text-base outline-hidden placeholder:text-muted-foreground focus-visible:!outline-none"
                  data-testid="new-dm-search"
                  disabled={isPending}
                  id="new-dm-search"
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setHighlightedRecipientPubkey(null);
                    setSubmitErrorMessage(null);
                    setIsRecipientPickerOpen(true);
                  }}
                  onFocus={() => setIsRecipientPickerOpen(true)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      if (inspectedRecipientPubkey) {
                        setInspectedRecipientPubkey(null);
                        return;
                      }
                      setHighlightedRecipientPubkey(null);
                      setIsRecipientPickerOpen(false);
                      return;
                    }

                    if (
                      (event.key === "ArrowDown" || event.key === "ArrowUp") &&
                      orderedSearchResults.length > 0
                    ) {
                      event.preventDefault();
                      setIsRecipientPickerOpen(true);
                      setHighlightedRecipientPubkey(() => {
                        const current = highlightedRecipientIndex;
                        if (current < 0) {
                          const initialIndex =
                            event.key === "ArrowDown"
                              ? 0
                              : orderedSearchResults.length - 1;
                          return (
                            orderedSearchResults[initialIndex]?.pubkey ?? null
                          );
                        }

                        const direction = event.key === "ArrowDown" ? 1 : -1;
                        const nextIndex =
                          (current + direction + orderedSearchResults.length) %
                          orderedSearchResults.length;
                        return orderedSearchResults[nextIndex]?.pubkey ?? null;
                      });
                      return;
                    }

                    if (
                      event.key === "Backspace" &&
                      searchQuery.length === 0 &&
                      selectedUsers.length > 0
                    ) {
                      event.preventDefault();
                      const lastRecipient =
                        selectedUsers[selectedUsers.length - 1];
                      if (lastRecipient) {
                        document
                          .querySelector<HTMLElement>(
                            `[data-testid="new-dm-selected-${lastRecipient.pubkey}"]`,
                          )
                          ?.dispatchEvent(
                            new MouseEvent("click", {
                              bubbles: true,
                              detail: 0,
                            }),
                          );
                      }
                      return;
                    }

                    if (event.key !== "Enter") {
                      return;
                    }

                    if (searchQuery.trim().length === 0) {
                      if (highlightedRecipient) {
                        event.preventDefault();
                        handleSelectUser(highlightedRecipient);
                      }
                      return;
                    }

                    const keyboardSelection =
                      highlightedRecipient ??
                      getKeyboardSearchSelection({
                        currentQuery: searchQuery,
                        rankedQuery: deferredSearchQuery,
                        results: orderedSearchResults,
                      });
                    if (!keyboardSelection) {
                      return;
                    }

                    event.preventDefault();
                    handleResultSelect(keyboardSelection);
                  }}
                  ref={searchInputRef}
                  role="combobox"
                  spellCheck={false}
                  type="text"
                  value={searchQuery}
                />
              </div>
            </PopoverAnchor>
            <PopoverContent
              align="start"
              // Under the frame the list starts where "To:" and the message
              // box do: the field reaches 8 past them on each side.
              alignOffset={shellFrame ? 8 : undefined}
              className={
                shellFrame
                  ? "w-[min(36rem,calc(var(--radix-popover-trigger-width)-1rem),calc(100vw-3rem))] overflow-hidden p-0"
                  : "w-[min(36rem,var(--radix-popover-trigger-width),calc(100vw-3rem))] overflow-hidden p-0"
              }
              data-testid="new-message-recipient-popover"
              onCloseAutoFocus={(event) => event.preventDefault()}
              onInteractOutside={(event) => {
                const target = event.detail.originalEvent.target;
                if (
                  target instanceof Element &&
                  (toFieldRef.current?.contains(target) ||
                    Boolean(target.closest("[data-recipient-key-popover]")))
                ) {
                  event.preventDefault();
                }
              }}
              onOpenAutoFocus={(event) => event.preventDefault()}
              side="bottom"
              sideOffset={6}
            >
              <div
                className="max-h-80 overflow-y-auto"
                data-testid="new-dm-results"
                style={
                  resultsMaxHeight === null
                    ? undefined
                    : { maxHeight: resultsMaxHeight }
                }
                id="new-dm-results"
                onScroll={handleDirectoryScroll}
                role="listbox"
              >
                {residentSearchResults.length > 0 ? (
                  <section
                    aria-labelledby="new-dm-residents-label"
                    data-testid="new-dm-directory-results"
                  >
                    <p
                      className="px-4 pb-1 pt-3 font-mono text-2xs uppercase tracking-caps-wide text-muted-foreground"
                      id="new-dm-residents-label"
                    >
                      Residents
                    </p>
                    {residentSearchResults.map((user) => {
                      const isSelected = selectedUsers.some(
                        (selectedUser) => selectedUser.pubkey === user.pubkey,
                      );
                      return (
                        <NewMessageResultRow
                          currentPubkey={currentPubkey}
                          disabled={
                            isPending ||
                            (hasReachedRecipientLimit && !isSelected)
                          }
                          isAlreadySelected={isSelected}
                          isKeyboardHighlighted={
                            highlightedRecipient?.pubkey === user.pubkey
                          }
                          key={user.pubkey}
                          onSelect={handleResultSelect}
                          ownerProfiles={ownerProfiles}
                          user={user}
                        />
                      );
                    })}
                  </section>
                ) : null}
                {directRuntimeContacts.length > 0 ? (
                  <section
                    aria-labelledby="direct-runtime-contacts-label"
                    className={
                      residentSearchResults.length > 0
                        ? "border-t border-border/60"
                        : undefined
                    }
                    data-testid="direct-runtime-contacts"
                  >
                    <p
                      className="px-4 pb-1 pt-3 font-mono text-2xs uppercase tracking-caps-wide text-muted-foreground"
                      id="direct-runtime-contacts-label"
                    >
                      Message a runtime
                    </p>
                    {directRuntimeContacts.map((contact) => (
                      <DirectRuntimeContactRow
                        contact={contact}
                        isPending={
                          creatingDirectRuntimeId === contact.runtimeId
                        }
                        key={contact.runtimeId}
                        onSelect={(selected) => {
                          void handleDirectRuntimeSelect(selected);
                        }}
                      />
                    ))}
                  </section>
                ) : null}
                {peopleSearchResults.length > 0 ? (
                  <section
                    aria-labelledby="new-dm-people-label"
                    className="border-t border-border/60"
                    data-testid={
                      residentSearchResults.length > 0
                        ? "new-dm-people-results"
                        : "new-dm-directory-results"
                    }
                  >
                    <p
                      className="px-4 pb-1 pt-3 font-mono text-2xs uppercase tracking-caps-wide text-muted-foreground"
                      id="new-dm-people-label"
                    >
                      People
                    </p>
                    {peopleSearchResults.map((user) => {
                      const isSelected = selectedUsers.some(
                        (selectedUser) => selectedUser.pubkey === user.pubkey,
                      );
                      return (
                        <NewMessageResultRow
                          currentPubkey={currentPubkey}
                          disabled={
                            isPending ||
                            (hasReachedRecipientLimit && !isSelected)
                          }
                          isAlreadySelected={isSelected}
                          isKeyboardHighlighted={
                            highlightedRecipient?.pubkey === user.pubkey
                          }
                          key={user.pubkey}
                          onSelect={handleResultSelect}
                          ownerProfiles={ownerProfiles}
                          user={user}
                        />
                      );
                    })}
                  </section>
                ) : residentSearchResults.length === 0 &&
                  (isDirectoryLoading || isSearchTransitionPending) ? (
                  <div
                    aria-busy="true"
                    aria-label="Loading people and agents"
                    className="space-y-3 px-4 py-3"
                    data-testid="new-dm-loading"
                    role="status"
                  >
                    {["w-40", "w-32", "w-48"].map((nameWidth) => (
                      <div className="flex items-center gap-3" key={nameWidth}>
                        <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                          <Skeleton className={`h-4 ${nameWidth}`} />
                          <Skeleton className="h-3 w-24" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : residentSearchResults.length === 0 &&
                  directRuntimeContacts.length === 0 ? (
                  <p
                    className="px-4 py-3 text-sm text-muted-foreground"
                    data-testid="new-dm-empty"
                  >
                    {deferredSearchQuery.length === 0
                      ? "No people or agents available to message."
                      : "No matching users."}
                  </p>
                ) : null}
              </div>
            </PopoverContent>
          </Popover>

          {isPending ? (
            <span
              className="shrink-0 pl-2 text-sm text-muted-foreground"
              data-testid="new-dm-opening"
            >
              Opening…
            </span>
          ) : null}
        </div>
      </header>

      <div
        className="min-h-0 flex-1 bg-background"
        data-luca-floor
        data-testid="new-message-body"
        ref={bodyRef}
      />

      {runtimeContext && runtimeContextEnvelope ? (
        <section
          aria-label={`${runtimeContext.runtimeLabel} session context`}
          className="mx-5 mb-2 overflow-hidden rounded-xl border border-border/55 bg-card/25"
          data-testid="new-message-runtime-context"
        >
          <div className="flex items-center justify-between gap-3 border-b border-border/45 px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-medium">
                Starting with {runtimeContext.runtimeLabel} context
              </p>
              <p className="mt-0.5 text-2xs text-muted-foreground">
                Included visibly with your first message
              </p>
            </div>
            <button
              aria-label="Remove session context"
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() =>
                clearRuntimeSessionContext(runtimeContext.sessionId)
              }
              type="button"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <pre className="buzz-sidebar-scrollbar max-h-44 overflow-y-auto whitespace-pre-wrap px-3 py-2.5 font-sans text-xs leading-relaxed text-muted-foreground">
            {runtimeContextEnvelope}
          </pre>
        </section>
      ) : null}

      {hasReachedRecipientLimit ? (
        <p
          className="px-5 pb-2 text-sm text-muted-foreground"
          data-testid="new-dm-limit"
        >
          DMs support up to nine people, including you.
        </p>
      ) : null}
      {searchError ? (
        <p className="px-5 pb-2 text-sm text-destructive">
          {searchError.message}
        </p>
      ) : null}
      {submitErrorMessage ? (
        <p className="px-5 pb-2 text-sm text-destructive">
          {submitErrorMessage}
        </p>
      ) : null}
      {directRuntimeErrorMessage ? (
        <p
          className="px-5 pb-2 text-sm text-destructive"
          data-testid="direct-runtime-error"
          role="alert"
        >
          {directRuntimeErrorMessage}
        </p>
      ) : null}

      <MessageComposer
        capabilityResidents={selectedUsers
          .filter((user) =>
            managedResidentPubkeys.has(normalizePubkey(user.pubkey)),
          )
          .map((user) => ({
            pubkey: normalizePubkey(user.pubkey),
            name: formatRecipientName(user),
          }))}
        channelName="new message"
        channelType="dm"
        containerClassName="px-5"
        disabled={isPending || selectedUsers.length === 0}
        isSending={isPending}
        initialSkillId={routeSearch.skillId}
        onPrepareSendChannel={prepareSendChannel}
        onPreparingMentionSendChange={setIsPreparingMentionSend}
        onSend={sendFirstMessage}
        placeholder={composerPlaceholder}
      />
      {/* Spacer only: it sits inside the conversation surface, which already
          paints this exact tone in opaque themes — an own background here
          was redundant there and read as an opaque slab under glass. */}
      <div aria-hidden="true" className="min-h-8 px-5 pb-1.5" />
    </div>
  );
}

/** The popover's gap under the To field (its `sideOffset`) and its border. */
const RECIPIENT_LIST_OFFSET = 6 + 2;
/** Air kept between the recipient list and the message box. */
const RECIPIENT_LIST_CLEARANCE = 8;
/** The list's own cap, `max-h-80`. */
const RECIPIENT_LIST_CAP = 320;

/**
 * Under the frame the recipient list never covers the message box (WP-19):
 * its height is the room between the To field and the top of what sits
 * under the page's empty body (the composer, or a note above it), measured
 * whenever either changes size. Off the frame: no cap beyond `max-h-80`.
 */
function useRecipientListRoom(
  enabled: boolean,
  fieldRef: React.RefObject<HTMLDivElement | null>,
  bodyRef: React.RefObject<HTMLDivElement | null>,
): number | null {
  const [room, setRoom] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const field = fieldRef.current;
    const body = bodyRef.current;
    if (!enabled || !field || !body) {
      setRoom(null);
      return;
    }
    const measure = () => {
      const space =
        body.getBoundingClientRect().bottom -
        field.getBoundingClientRect().bottom -
        RECIPIENT_LIST_OFFSET -
        RECIPIENT_LIST_CLEARANCE;
      setRoom(Math.max(0, Math.min(RECIPIENT_LIST_CAP, Math.floor(space))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    observer.observe(body);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [enabled, fieldRef, bodyRef]);
  return room;
}

function runtimeSearchLabel(runtimeId: string): string {
  switch (runtimeId) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "kimi":
      return "Kimi Code";
    case "grok":
      return "Grok";
    case "antigravity":
      return "Antigravity";
    case "hermes":
      return "Hermes";
    case "openclaw":
      return "OpenClaw";
    default:
      return runtimeId;
  }
}
