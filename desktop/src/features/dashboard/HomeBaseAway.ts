import * as React from "react";

import {
  activityNameOf,
  activityRecordLine,
} from "@/app/shell/placeRails/activityRecordLine";
import {
  managedAgentsQueryKey,
  useManagedAgentsQuery,
} from "@/features/agents/hooks";
import { useCommunities } from "@/features/communities/useCommunities";
import { useAllProvenanceQuery } from "@/features/provenance/useAgentProvenance";
import { useIdentityQuery } from "@/shared/api/hooks";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import type { Channel } from "@/shared/api/types";
import type { ListStanding } from "@/shared/lib/listStanding";
import { normalizePubkey } from "@/shared/lib/pubkey";
import { useAskAgain } from "./homeAskAgain";
import { useHomeAwayStory } from "./HomeAwayWatch";
import {
  type HomeBaseAwayLine,
  homeBaseAway,
  homeBaseRoomName,
} from "./homeBaseModel";

/** A record not answered this long after it was asked for is shown as not
 *  loaded, as Home's other parts are (WP-68). */
const SILENT_MS = 8000;

/** While he is away with Home on screen, the signed record is read again
 *  this often, so what agents sign comes as it happens. */
const LIVE_EVERY_MS = 60_000;

/**
 * What happened while he was away (WP-69), from the two records Home reads
 * it from: All work's tasks (Home's own list of them, with where it stands)
 * and All activity's signed record, read fresh when the story is open, page
 * by page back to where the story starts. Nothing is read while no story
 * can be told: the first time ever, or with no time between where it starts
 * and his return.
 */
export function useHomeAway({
  channels,
  nameOf,
  overdue,
  roomOf,
  tasks,
  tasksStanding,
}: {
  /** The conversations Home already holds, to tell a chat with one agent. */
  channels: readonly Channel[];
  nameOf: (pubkey: string) => string;
  /** Home has been open eight seconds. */
  overdue: boolean;
  roomOf: (conversationId: string) => string;
  tasks: readonly RuntimeTaskProjection[];
  tasksStanding: ListStanding;
}) {
  const story = useHomeAwayStory();
  const open = Boolean(story && (story.away || story.backAt > story.since));
  const owner = useIdentityQuery().data?.pubkey ?? null;
  const agentsQuery = useManagedAgentsQuery();
  const agents = React.useMemo(
    () => agentsQuery.data ?? [],
    [agentsQuery.data],
  );
  const pubkeys = React.useMemo(
    () => (open ? agents.map((agent) => agent.pubkey) : []),
    [agents, open],
  );
  const provenance = useAllProvenanceQuery(pubkeys);
  const authors = pubkeys.join(",");
  const { refetch } = provenance;

  // Read fresh whenever the story opens or its authors change: a copy kept
  // from before may not hold what happened since.
  React.useEffect(() => {
    if (!open || !authors) return;
    void refetch({ cancelRefetch: false });
  }, [authors, open, refetch]);
  // Live while he is away.
  const away = Boolean(story?.away);
  React.useEffect(() => {
    if (!away || !authors) return;
    const timer = window.setInterval(
      () => void refetch({ cancelRefetch: false }),
      LIVE_EVERY_MS,
    );
    return () => window.clearInterval(timer);
  }, [authors, away, refetch]);
  // Silent this long since it was asked for: as if it failed.
  const asked = open ? `${story?.since}:${authors}` : null;
  const [silent, setSilent] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (asked === null) return;
    const timer = window.setTimeout(() => setSilent(asked), SILENT_MS);
    return () => window.clearTimeout(timer);
  }, [asked]);

  const records = React.useMemo(
    () => provenance.data?.pages.flatMap((page) => page.records) ?? [],
    [provenance.data],
  );
  // Back to where the story starts, a page at a time.
  const oldest = records.reduce(
    (least, record) => Math.min(least, record.createdAt * 1000),
    Number.POSITIVE_INFINITY,
  );
  const deeper = Boolean(
    story &&
      open &&
      provenance.hasNextPage &&
      records.length > 0 &&
      oldest > story.since,
  );
  const { fetchNextPage, isFetchingNextPage } = provenance;
  React.useEffect(() => {
    if (deeper && !isFetchingNextPage) void fetchNextPage();
  }, [deeper, fetchNextPage, isFetchingNextPage]);

  const agentsFailed = agentsQuery.data === undefined && agentsQuery.isError;
  const activity: ListStanding = !open
    ? "answered"
    : agentsFailed || provenance.isError
      ? "failed"
      : agentsQuery.data === undefined ||
          (pubkeys.length > 0 && (!provenance.isFetchedAfterMount || deeper))
        ? "unanswered"
        : "answered";
  const activityLate = activity === "unanswered" && silent === asked;
  const tasksLate = tasksStanding === "unanswered" && overdue;
  const failed =
    open &&
    (activity === "failed" ||
      activityLate ||
      tasksStanding === "failed" ||
      tasksLate);
  /** Both records have answered (or the story cannot be told). */
  const answered =
    !open || (activity !== "unanswered" && tasksStanding !== "unanswered");

  const sayName = React.useMemo(
    () => activityNameOf(agents, nameOf),
    [agents, nameOf],
  );
  // A conversation as the messages line names it: a chat with one agent as
  // `your chat with Luca`, any other by its own name (round 3).
  const nameRoom = React.useMemo(() => {
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    const agentKeys = new Set(
      agents.map((agent) => normalizePubkey(agent.pubkey)),
    );
    return (id: string) =>
      homeBaseRoomName({
        agents: agentKeys,
        channel: byId.get(id),
        name: roomOf(id),
        nameOf: sayName,
        owner: owner ? normalizePubkey(owner) : null,
      });
  }, [agents, channels, owner, roomOf, sayName]);
  const since = story?.since ?? 0;
  const until = story && !story.away ? story.backAt : null;
  const { rows, talk } = React.useMemo(() => {
    if (!open) return { rows: [], talk: { count: 0, moreRooms: 0, rooms: [] } };
    const lines = records.map(
      (record): HomeBaseAwayLine => ({
        ...activityRecordLine(record, sayName, roomOf),
        key: `record:${record.event.id}`,
        kind: record.event.kind,
        room: record.channelId
          ? { id: record.channelId, name: nameRoom(record.channelId) }
          : null,
      }),
    );
    return homeBaseAway({ lines, nameOf, owner, since, tasks, until });
  }, [
    nameOf,
    nameRoom,
    open,
    owner,
    records,
    roomOf,
    sayName,
    since,
    tasks,
    until,
  ]);

  // Where the signed record is kept, as useAllProvenanceQuery keys it, so
  // Try again can drop a read of it still out (round 3).
  const { activeCommunity } = useCommunities();
  const provenanceKey = [
    "provenance-all",
    activeCommunity?.id ?? "",
    activeCommunity?.relayUrl ?? "",
    normalizePubkey(owner ?? ""),
    [...new Set(pubkeys.map(normalizePubkey))].sort().join(","),
  ] as const;
  const askAgain = useAskAgain();
  const retry = (readTasks: () => void) => {
    if (tasksStanding !== "answered") readTasks();
    if (activity === "answered") return;
    if (agentsQuery.data === undefined)
      askAgain(managedAgentsQueryKey, () => agentsQuery.refetch());
    else askAgain(provenanceKey, () => refetch());
  };
  return {
    /** Both records have answered: Home may draw without waiting for it. */
    answered,
    /** One of them could not be read: only the line, never part of it. */
    failed,
    /** Reads again what could not be read; the task list by Home's own
     *  read of it. */
    retry,
    /** Tasks that ended and signed pieces of work, newest first. */
    rows,
    /** What was said, counted, with the rooms it was said in. */
    talk,
    /** The section is drawn as it truly is: rows, a known nothing, or no
     *  story to tell. A line saying it could not be loaded is not a look. */
    settled: answered && !failed,
    story,
    /** There is a story to tell, or to say could not be loaded. */
    open,
  };
}
