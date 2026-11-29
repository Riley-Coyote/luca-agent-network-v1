import * as React from "react";
import { type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { useAskFocusHandoff } from "@/app/shell/placeRails/ManagedAsks";
import {
  NeedsYouAsk,
  useNeedsYouItems,
} from "@/app/shell/placeRails/NeedsYouCard";
import { useManagedAgentsQuery } from "@/features/agents/hooks";
import {
  mergeRuntimeTasks,
  runtimeTaskAction,
} from "@/features/capabilities/lib/runtimeTaskPresentation";
import { ALL_RUNTIME_TASKS_KEY } from "@/features/capabilities/useAllRuntimeTasks";
import { useChannelsQuery } from "@/features/channels/hooks";
import {
  useRoomProjectCatalog,
  useRoomProjects,
} from "@/features/channels/lib/roomProjects";
import { useCommunities } from "@/features/communities/useCommunities";
import { useCanonicalLucaPubkey } from "@/features/luca/canonicalLucaResident";
import { managedElapsedReadout } from "@/features/messages/lib/managedOperationalStatus";
import { useProfileQuery } from "@/features/profile/hooks";
import {
  type useRuntimeConnectionsQuery,
  useRuntimeSessionsQuery,
} from "@/features/runtime-sessions/hooks";
import { buildChatListItems } from "@/features/sidebar/lib/chatListModel";
import {
  buildRailHomes,
  type RailHome,
  railHomeList,
} from "@/features/sidebar/lib/railHomes";
import { useDmSidebarMetadata } from "@/features/sidebar/useDmSidebarMetadata";
import { useIdentityQuery } from "@/shared/api/hooks";
import type {
  HarnessRuntimeFamily,
  HarnessSession,
} from "@/shared/api/tauriHarnessDashboard";
import {
  cancelRuntimeTask,
  type RuntimeTaskProjection,
} from "@/shared/api/tauriRuntimeTasks";
import { dashboardTaskInMotion } from "./DashboardSections";
import {
  HARNESS_NAMES,
  dashboardTaskTime,
  dashboardTaskWord,
} from "./dashboardModel";
import { Face, Section } from "./HomeBase";
import {
  type HomeBaseConversation,
  type HomeBaseMark,
  type HomeBasePlace,
  homeBaseGreeting,
  homeBaseOnThisMac,
  homeBasePlaces,
  homeBaseSentence,
} from "./homeBaseModel";
import { HomeBaseTop } from "./HomeBaseTop";
import { useHomeNativeSessionLists } from "./HomeNativeSessions";
import type { useCompanionHome } from "./useCompanionHome";

type Answerable = Pick<
  UseQueryResult<unknown>,
  "isError" | "isFetched" | "refetch"
>;
type OpenSession = (
  runtime: HarnessRuntimeFamily,
  session: HarnessSession,
) => void;
/** A part that could not be loaded: what to say, and how to ask again. */
type FailedPart = { what: string; retry: () => void };

const answered = (query: Answerable) => query.isFetched || query.isError;

/** A part that could not be loaded, in its place: one quiet line. */
function Failed({ part }: { part: FailedPart }) {
  return (
    <p className="pf-home-base-failed" role="status">
      {part.what}{" "}
      <button className="pf-home-base-quiet" onClick={part.retry} type="button">
        Try again
      </button>
    </p>
  );
}

/** A quiet line that opens more: Earlier, or how many more and where. */
function More({ children, ...rest }: React.ComponentProps<"button">) {
  return (
    <button
      className="pf-home-base-quiet pf-home-base-more"
      type="button"
      {...rest}
    >
      {children}
    </button>
  );
}

/** A conversation wears its home's face, as the rail draws it. */
function homeMark(home: RailHome): HomeBaseMark {
  return home.pubkey && (home.kind === "luca" || home.kind === "agent")
    ? { kind: "agent", key: home.pubkey }
    : { kind: "icon", icon: home.kind === "project" ? "project" : "room" };
}

/** Polyphonic's own conversations as the rail keeps them (railHomes.ts),
 *  each named and marked by its home, with its last message. */
function useConversations() {
  const query = useChannelsQuery();
  const owner = useIdentityQuery().data?.pubkey;
  const relay = useCommunities().activeCommunity?.relayUrl;
  const agents = useManagedAgentsQuery().data;
  const luca = useCanonicalLucaPubkey();
  const channels = React.useMemo(
    () =>
      (query.data ?? []).filter(
        (channel) => channel.isMember && channel.archivedAt === null,
      ),
    [query.data],
  );
  const directMessages = React.useMemo(
    () => channels.filter((channel) => channel.channelType === "dm"),
    [channels],
  );
  const { dmChannelLabels } = useDmSidebarMetadata({
    currentPubkey: owner,
    directMessages,
  });
  const projectByChannelId = useRoomProjects(channels, owner, relay);
  const projects = useRoomProjectCatalog(channels, owner, relay);
  const list = React.useMemo(() => {
    const homes = buildRailHomes({
      agents: (agents ?? []).map(({ name, pubkey }) => ({ name, pubkey })),
      items: buildChatListItems({
        channels,
        currentPubkey: owner,
        labels: dmChannelLabels,
      }),
      primaryPubkey: luca,
      projectByChannelId,
      projects,
    });
    return railHomeList(homes).flatMap((home) =>
      [home.main, ...home.sessions].flatMap((chat): HomeBaseConversation[] =>
        chat?.channel.lastMessageAt
          ? [
              {
                channelId: chat.channel.id,
                lastMessageAt: chat.channel.lastMessageAt,
                mark: homeMark(home),
                name: chat === home.main ? home.name : chat.label,
              },
            ]
          : [],
      ),
    );
  }, [
    agents,
    channels,
    dmChannelLabels,
    luca,
    owner,
    projectByChannelId,
    projects,
  ]);
  return { list, query };
}

/**
 * The real Home (WP-66, slice 1), under the `home-base` preview override:
 * the day, the person's own Now as the headline (WP-67), the greeting and a
 * sentence composed from counts as its standfirst, then what is waiting on
 * you, where you left off and what is in motion, every row from the lists,
 * hooks and calls Needs you, Work in motion and All work already use. The
 * day, Now and the greeting show at once; the rest arrives together, at its
 * first answers or after one second. A part that failed says so in place. It
 * shows no drawing: the app has no source of them yet.
 */
export function HomeBaseLive({
  companion,
  connections,
  now,
  nowKey,
  onAllWork,
  openSession,
  openTask,
  taskQuery,
  tasks,
}: {
  companion: ReturnType<typeof useCompanionHome>;
  connections: ReturnType<typeof useRuntimeConnectionsQuery>;
  now: number;
  /** Where this profile's Now is kept on this Mac (HomeBaseTop.tsx). */
  nowKey: string | null;
  onAllWork: () => void;
  openSession: OpenSession;
  openTask: (task: RuntimeTaskProjection) => void;
  taskQuery: Answerable;
  tasks: readonly RuntimeTaskProjection[];
}) {
  const name = useProfileQuery().data?.displayName;
  const needs = useNeedsYouItems();
  const lists = useHomeNativeSessionLists(companion);
  const claudeTitles = useRuntimeSessionsQuery("claude_code");
  const codexTitles = useRuntimeSessionsQuery("codex");
  const conversations = useConversations();
  const moving = tasks.filter(dashboardTaskInMotion);

  const claude = lists[0]?.data?.sessions;
  const codex = lists[1]?.data?.sessions;
  const places = React.useMemo(
    () =>
      homeBasePlaces({
        conversations: conversations.list,
        sessions: { claude_code: claude, codex },
        titles: {
          claude_code: claudeTitles.data?.sessions,
          codex: codexTitles.data?.sessions,
        },
      }),
    [claude, claudeTitles.data, codex, codexTitles.data, conversations.list],
  );
  const unread: FailedPart[] = [
    ...(["claude_code", "codex"] as const).flatMap((runtime, index) =>
      lists[index]?.isError
        ? [
            {
              retry: () => void lists[index]?.refetch(),
              what: `${HARNESS_NAMES[runtime]} sessions could not be loaded.`,
            },
          ]
        : [],
    ),
    ...(conversations.query.isError
      ? [
          {
            retry: () => void conversations.query.refetch(),
            what: "Conversations could not be loaded.",
          },
        ]
      : []),
  ];

  const [late, setLate] = React.useState(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), 1000);
    return () => window.clearTimeout(timer);
  }, []);
  const sessionsRead = Boolean(companion.channel && companion.ready);
  const sources = [taskQuery, connections, conversations.query];
  const arrived =
    late ||
    ([...sources, claudeTitles, codexTitles].every(answered) &&
      (!sessionsRead || lists.every(answered)));

  const day = new Date(now);
  const mac = homeBaseOnThisMac(connections.data ?? []);
  return (
    <div className="pf-home-base" data-state="real" data-testid="home-base">
      <HomeBaseTop
        day={day.toLocaleDateString(undefined, {
          weekday: "long",
          month: "long",
          day: "numeric",
        })}
        nowKey={nowKey}
        standfirst={
          <>
            {homeBaseGreeting(day.getHours(), name)}
            {arrived ? (
              <>
                {" "}
                <span className="pf-home-base-sentence">
                  {homeBaseSentence(needs.items.length, moving.length)}
                </span>
              </>
            ) : null}
          </>
        }
      />
      {arrived ? (
        <>
          <Waiting needs={needs} />
          <LeftOff
            now={now}
            openSession={openSession}
            places={places}
            unread={unread}
          />
          <Motion
            failed={
              taskQuery.isError
                ? {
                    retry: () => void taskQuery.refetch(),
                    what: "Your tasks could not be loaded.",
                  }
                : null
            }
            moving={moving}
            now={now}
            onAllWork={onAllWork}
            openTask={openTask}
          />
          {connections.isError ? (
            <Failed
              part={{
                retry: () => void connections.refetch(),
                what: "The tools on this Mac could not be checked.",
              }}
            />
          ) : mac.ready.length > 0 ? (
            <p className="pf-home-base-mac">
              On this Mac: {mac.ready.join(", ")}
            </p>
          ) : null}
          {mac.signIn.length > 0 ? (
            <p className="pf-home-base-mac">
              Needs a sign-in: {mac.signIn.join(", ")}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** Waiting on you: Needs you's own rows, at most five, each answered here
 *  exactly as there; then how many more, which opens Needs you. */
function Waiting({ needs }: { needs: ReturnType<typeof useNeedsYouItems> }) {
  const { goNeedsYou } = useAppNavigation();
  const shown = needs.items.slice(0, 5);
  // An answered ask leaves while it holds focus: focus moves to the next.
  const keys = React.useMemo(
    () => needs.items.slice(0, 5).map((item) => item.key),
    [needs.items],
  );
  const { listRef, onFocus } = useAskFocusHandoff(keys);
  if (shown.length === 0) return null;
  const more = needs.items.length - shown.length;
  return (
    <Section
      label="Waiting on you"
      list={{ className: "pf-home-base-asks", onFocus, ref: listRef }}
      more={
        more > 0 ? (
          <More onClick={() => void goNeedsYou()}>{more} more in Activity</More>
        ) : null
      }
    >
      {shown.map((item) => (
        <NeedsYouAsk
          common={{
            "data-ask-key": item.key,
            "data-needs-kind": item.kind,
            "data-testid": `home-base-ask-${item.key}`,
            face: <Face mark={{ kind: "agent", key: item.askedBy }} />,
            onOpen: () => needs.openItem(item),
          }}
          item={item}
          key={item.key}
          nameOf={needs.nameOf}
          projectSourceIds={needs.sourceIdsOf(item.conversationId)}
          summary={needs.nameOf(item.askedBy)}
        />
      ))}
    </Section>
  );
}

/** Where you left off: three places, newest first; Earlier unfolds up to
 *  ten in place. A list that could not be read says so under them. */
function LeftOff({
  now,
  openSession,
  places,
  unread,
}: {
  now: number;
  openSession: OpenSession;
  places: readonly HomeBasePlace[];
  unread: readonly FailedPart[];
}) {
  const { goChannel } = useAppNavigation();
  const [all, setAll] = React.useState(false);
  // Earlier leaves as it unfolds: focus goes on to the first place it showed.
  const fourth = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (all) fourth.current?.focus();
  }, [all]);
  if (places.length === 0 && unread.length === 0) return null;
  return (
    <Section
      label="Where you left off"
      more={
        <>
          {!all && places.length > 3 ? (
            <More
              aria-label="Earlier places you left off"
              onClick={() => setAll(true)}
            >
              Earlier
            </More>
          ) : null}
          {unread.map((part) => (
            <Failed key={part.what} part={part} />
          ))}
        </>
      }
    >
      {(all ? places : places.slice(0, 3)).map((place, index) => {
        const when = dashboardTaskTime(new Date(place.at).toISOString(), now);
        const row =
          place.kind === "session"
            ? {
                label: `Pick up ${place.folder}${place.title ? `, ${place.title}` : ""}, in ${HARNESS_NAMES[place.runtime]}, ${when}`,
                mark: { kind: "app", runtimeId: place.runtime } as const,
                name: place.folder,
                open: () => openSession(place.runtime, place.session),
                what: place.title,
              }
            : {
                label: `Pick up ${place.conversation.name}, ${when}`,
                mark: place.conversation.mark,
                name: place.conversation.name,
                open: () => void goChannel(place.conversation.channelId),
                what: null,
              };
        return (
          <li
            className="pf-home-base-row"
            data-place={place.kind}
            key={place.key}
          >
            <button
              aria-label={row.label}
              className="pf-home-base-open"
              onClick={row.open}
              ref={index === 3 ? fourth : undefined}
              type="button"
            >
              <Face mark={row.mark} />
              <span className="pf-home-base-words">
                <span className="pf-home-base-lead">{row.name}</span>
                {row.what ? (
                  <span className="pf-home-base-rest">{row.what}</span>
                ) : null}
              </span>
              <span className="pf-home-base-pickup">Pick up</span>
              <span className="pf-home-base-time">{when}</span>
            </button>
          </li>
        );
      })}
    </Section>
  );
}

/** In motion: the tasks Work in motion reads, at most five, each with Stop
 *  where the task card offers it, stopping as the card stops; then how many
 *  more, which opens All work. */
function Motion({
  failed,
  moving,
  now,
  onAllWork,
  openTask,
}: {
  failed: FailedPart | null;
  moving: readonly RuntimeTaskProjection[];
  now: number;
  onAllWork: () => void;
  openTask: (task: RuntimeTaskProjection) => void;
}) {
  const queryClient = useQueryClient();
  const inFlight = React.useRef(new Set<string>());
  const [stopping, setStopping] = React.useState<ReadonlySet<string>>(
    new Set(),
  );
  const stop = async (task: RuntimeTaskProjection) => {
    if (inFlight.current.has(task.taskId)) return;
    inFlight.current.add(task.taskId);
    setStopping(new Set(inFlight.current));
    try {
      const updated = await cancelRuntimeTask(task.taskId);
      if (
        updated.taskId !== task.taskId ||
        updated.conversationId !== task.conversationId
      )
        throw new Error("The task stop receipt could not be verified.");
      queryClient.setQueryData<RuntimeTaskProjection[]>(
        ALL_RUNTIME_TASKS_KEY,
        (current = []) => mergeRuntimeTasks(current, [updated]),
      );
    } catch (cause) {
      toast.error(
        cause instanceof Error
          ? cause.message
          : typeof cause === "string"
            ? cause
            : "The task could not be stopped. Its outcome is unchanged.",
      );
    } finally {
      inFlight.current.delete(task.taskId);
      setStopping(new Set(inFlight.current));
    }
  };
  if (moving.length === 0 && !failed) return null;
  return (
    <Section
      label="In motion"
      more={
        <>
          {moving.length > 5 ? (
            <More onClick={onAllWork}>
              {moving.length - 5} more in All work
            </More>
          ) : null}
          {failed ? <Failed part={failed} /> : null}
        </>
      }
    >
      {moving.slice(0, 5).map((task) => {
        const harness = HARNESS_NAMES[task.runtimeFamily];
        const started = Date.parse(task.startedAt);
        const elapsed = Number.isFinite(started)
          ? managedElapsedReadout(Math.max(0, now - started))
          : null;
        // Only a task that is not plainly working says what it is doing.
        const word = task.state === "active" ? null : dashboardTaskWord(task);
        return (
          <li className="pf-home-base-row" key={task.taskId}>
            <button
              aria-label={[task.summary, word, `in ${harness}`, elapsed]
                .filter(Boolean)
                .join(", ")}
              className="pf-home-base-open"
              onClick={() => openTask(task)}
              type="button"
            >
              <Face mark={{ kind: "app", runtimeId: task.runtimeFamily }} />
              <span className="pf-home-base-words">
                <span className="pf-home-base-lead">{task.summary}</span>
                {word ? (
                  <span className="pf-home-base-rest">{word}</span>
                ) : null}
              </span>
              {elapsed ? (
                <span className="pf-home-base-time">{elapsed}</span>
              ) : null}
            </button>
            {runtimeTaskAction(task) === "stop" ? (
              <span className="pf-home-base-actions">
                <button
                  aria-label={`Stop ${task.summary} in ${harness}`}
                  className="pf-home-base-quiet"
                  disabled={stopping.has(task.taskId)}
                  onClick={() => void stop(task)}
                  type="button"
                >
                  Stop
                </button>
              </span>
            ) : null}
          </li>
        );
      })}
    </Section>
  );
}
