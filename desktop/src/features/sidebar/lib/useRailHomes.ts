import * as React from "react";
import { useQueries } from "@tanstack/react-query";

import { useManagedAgentsQuery } from "@/features/agents/hooks";
import {
  type RoomProject,
  useRoomProjectCatalog,
  useRoomProjects,
} from "@/features/channels/lib/roomProjects";
import {
  PENDING_NATIVE_IMPORT_PREFIX,
  usePendingNativeImports,
} from "@/features/onboarding/onboardingBackgroundImport";
import { useUsersBatchQuery } from "@/features/profile/hooks";
import { resolveIdentityDisplayName } from "@/features/profile/lib/identity";
import {
  buildChatListItems,
  type ChatListItem,
} from "@/features/sidebar/lib/chatListModel";
import {
  buildRailHomes,
  type CreatedAtById,
} from "@/features/sidebar/lib/railHomes";
import { useDmSidebarMetadata } from "@/features/sidebar/useDmSidebarMetadata";
import type { AgentRailAgent } from "@/features/sidebar/ui/AgentRail";
import { getChannelDetails } from "@/shared/api/tauri";
import type { Channel } from "@/shared/api/types";
import { useDeferredLoad } from "@/shared/hooks/useDeferredStartup";

/**
 * What the Chats rail builds its homes from, gathered in one place, so every
 * place that names a conversation names it as the rail does (WP-66 round 2,
 * decision 4): the rail itself (AppSidebar's inputs, ShellRail's homes) and
 * Home. Each call reads the same queries, so the answers are the same.
 */

/** The agents the rail lists: this Mac's residents, and those still arriving
 *  from setup, by name. */
export function useRailAgents(): AgentRailAgent[] {
  const managedAgentsQuery = useManagedAgentsQuery();
  // Agents chosen during setup are brought in behind the first conversation.
  // They are in the rail from the first moment, in the state the rail already
  // has for a resident that exists but is not up yet, and their row becomes an
  // ordinary one the instant the real record arrives.
  const pendingImports = usePendingNativeImports();
  return React.useMemo(() => {
    const residents = [...(managedAgentsQuery.data ?? [])].map((agent) => ({
      name: agent.name,
      avatarUrl: agent.avatarUrl,
      personaId: agent.personaId,
      pubkey: agent.pubkey,
      waking: agent.waking,
      lastError: agent.lastError,
    }));
    const present = new Set(
      residents.map((agent) => agent.name.toLocaleLowerCase()),
    );
    const arriving = pendingImports
      .filter((entry) => !present.has(entry.displayName.toLocaleLowerCase()))
      .map((entry) => ({
        name: entry.displayName,
        avatarUrl: null,
        personaId: null,
        pubkey: `${PENDING_NATIVE_IMPORT_PREFIX}${entry.semanticId}`,
        waking: entry.error === null,
        lastError: entry.error,
      }));
    return [...residents, ...arriving].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [managedAgentsQuery.data, pendingImports]);
}

/**
 * The rail's chats and the projects its rooms belong to, from the channels it
 * lists. A direct conversation's names wait a moment unless it is the open
 * one (`openChannelId`).
 */
export function useRailChats({
  channels,
  currentPubkey,
  fallbackDisplayName,
  openChannelId,
  profileDisplayName,
  relayUrl,
}: {
  channels: Channel[];
  currentPubkey?: string;
  fallbackDisplayName?: string;
  /** The conversation open in the main view, if one is. */
  openChannelId: string | null;
  profileDisplayName?: string | null;
  relayUrl?: string;
}) {
  const roomProjects = useRoomProjects(channels, currentPubkey, relayUrl);
  const projectCatalog = useRoomProjectCatalog(
    channels,
    currentPubkey,
    relayUrl,
  );
  const directMessages = React.useMemo(
    () => channels.filter((channel) => channel.channelType === "dm"),
    [channels],
  );
  const isSelectedDirectMessage =
    openChannelId !== null &&
    directMessages.some((channel) => channel.id === openChannelId);
  const shouldLoadDmMetadata = useDeferredLoad({
    immediate: isSelectedDirectMessage,
    timeoutMs: 400,
  });
  const { dmChannelLabels, dmParticipantsByChannelId, dmPresenceByChannelId } =
    useDmSidebarMetadata({
      currentPubkey,
      directMessages,
      enabled: shouldLoadDmMetadata,
      fallbackDisplayName,
      profileDisplayName,
    });
  const chatListItems = React.useMemo(
    () =>
      buildChatListItems({ channels, labels: dmChannelLabels, currentPubkey }),
    [channels, currentPubkey, dmChannelLabels],
  );
  return {
    chatListItems,
    directMessages,
    dmChannelLabels,
    dmParticipantsByChannelId,
    dmPresenceByChannelId,
    projectCatalog,
    roomProjects,
  };
}

/** The rail's homes (railHomes.ts) from its agents and chats, and when each
 *  chat nothing has been said in yet was made. */
/** Each detail's creation time, in order. Only the times are kept, and an
 *  unchanged list stays the same array, so a detail read or going stale
 *  redraws nothing (WP-88). */
function createdAtOf(
  results: ReadonlyArray<{ data?: { createdAt?: string | null } }>,
): Array<string | null> {
  return results.map((result) => result.data?.createdAt ?? null);
}

export function useRailHomes({
  agents,
  items,
  primaryPubkey,
  projectByChannelId,
  projects,
}: {
  agents: readonly AgentRailAgent[];
  items: readonly ChatListItem[];
  primaryPubkey: string | null;
  projectByChannelId: ReadonlyMap<string, RoomProject>;
  projects: readonly RoomProject[];
}) {
  // Everyone in the rail's chats who is not one of this Mac's agents, from
  // their profiles: their names, so a group is named by its members and never
  // by a chat, and whether they are an agent (Agents) or a person.
  const strangers = React.useMemo(() => {
    const known = new Set(agents.map((agent) => agent.pubkey.toLowerCase()));
    return [
      ...new Set(
        items.flatMap((item) =>
          item.participants.map((pubkey) => pubkey.toLowerCase()),
        ),
      ),
    ].filter((pubkey) => !known.has(pubkey));
  }, [agents, items]);
  const profiles = useUsersBatchQuery(strangers).data?.profiles;
  const { names, agentPubkeys } = React.useMemo(() => {
    const byKey = new Map<string, string>();
    const agentKeys = new Set<string>();
    for (const pubkey of strangers) {
      const profile = profiles?.[pubkey];
      if (!profile) continue;
      if (profile.isAgent) agentKeys.add(pubkey);
      const name = resolveIdentityDisplayName({
        displayName: profile.displayName,
        name: profile.name,
        nip05Handle: profile.nip05Handle,
        pubkey,
      });
      // "Person" is the resolver's own stand-in, not a name.
      if (name !== "Person") byKey.set(pubkey, name);
    }
    return { names: byKey, agentPubkeys: agentKeys };
  }, [profiles, strangers]);
  // A chat nothing has been said in yet is as recent as its making: its
  // creation time, from its details, fetched for those chats only.
  const quietIds = React.useMemo(
    () =>
      items
        .filter((item) => !item.channel.lastMessageAt)
        .map((item) => item.channel.id),
    [items],
  );
  const madeAt = useQueries({
    queries: quietIds.map((id) => ({
      queryKey: ["channels", id, "detail"],
      queryFn: () => getChannelDetails(id),
      staleTime: 30_000,
    })),
    combine: createdAtOf,
  });
  const createdAtById = React.useMemo<CreatedAtById>(() => {
    const byId = new Map<string, string>();
    madeAt.forEach((at, index) => {
      if (at) byId.set(quietIds[index], at);
    });
    return byId;
  }, [madeAt, quietIds]);
  const homes = React.useMemo(
    () =>
      buildRailHomes({
        items,
        agents,
        agentPubkeys,
        primaryPubkey,
        projects,
        projectByChannelId,
        names,
        createdAtById,
      }),
    [
      agentPubkeys,
      agents,
      createdAtById,
      items,
      names,
      primaryPubkey,
      projectByChannelId,
      projects,
    ],
  );
  return { createdAtById, homes };
}
