import * as React from "react";
import type { UseQueryResult } from "@tanstack/react-query";

import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import {
  type FollowedNeedItem,
  FollowedNeedRow,
  useFollowedNeedItems,
} from "@/app/shell/placeRails/FollowedNeedsList";
import { useAskFocusHandoff } from "@/app/shell/placeRails/ManagedAsks";
import {
  NeedsYouAsk,
  useNeedsYouItemsOf,
} from "@/app/shell/placeRails/NeedsYouCard";
import { PlaceAskLink } from "@/app/shell/placeRails/PlaceAskRow";
import { useNeedsYouStanding } from "@/app/shell/placeRails/useNeedsYou";
import { runtimeTaskAction } from "@/features/capabilities/lib/runtimeTaskPresentation";
import { ALL_RUNTIME_TASKS_KEY } from "@/features/capabilities/useAllRuntimeTasks";
import { useStopRuntimeTask } from "@/features/capabilities/useStopRuntimeTask";
import { channelsQueryKey, useChannelsQuery } from "@/features/channels/hooks";
import { useCommunities } from "@/features/communities/useCommunities";
import { useCanonicalLucaPubkey } from "@/features/luca/canonicalLucaResident";
import {
  runtimeTaskWords,
  taskNeedsYou,
} from "@/features/capabilities/lib/followedWords";
import { FollowedTag } from "@/features/capabilities/ui/FollowedTag";
import { useOpenCards } from "@/features/capabilities/waitingOnYouStore";
import { managedElapsedReadout } from "@/features/messages/lib/managedOperationalStatus";
import { useProfileQuery } from "@/features/profile/hooks";
import { ProjectProposalSettled } from "@/features/projects/ui/ProjectProposalAsk";
import { useSettledProjectRequests } from "@/features/projects/useProjectProposals";
import {
  runtimeConnectionsQueryKey,
  type useRuntimeConnectionsQuery,
} from "@/features/runtime-sessions/hooks";
import {
  useRailAgents,
  useRailChats,
  useRailHomes,
} from "@/features/sidebar/lib/useRailHomes";
import { useIdentityQuery } from "@/shared/api/hooks";
import type {
  HarnessRuntimeFamily,
  HarnessSession,
} from "@/shared/api/tauriHarnessDashboard";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import type { Channel } from "@/shared/api/types";
import { useQueryListStanding } from "@/shared/lib/listStanding";
import { dashboardTaskInMotion } from "./DashboardSections";
import { HARNESS_NAMES, dashboardTaskTime } from "./dashboardModel";
import { useAskAgain } from "./homeAskAgain";
import { homeAwayLooked } from "./homeAway";
import { Face, Section } from "./HomeBase";
import { useHomeAway } from "./HomeBaseAway";
import {
  type HomeBaseAwayRow,
  type HomeBaseAwayTalk,
  type HomeBasePlace,
  homeBaseConversations,
  homeBaseGreeting,
  homeBaseOnThisMac,
  homeBasePlaces,
  homeBaseSentence,
  homeBaseSince,
  homeBaseTalkLine,
  homeBaseWaiting,
  homeBaseWaitingSlice,
  homeBaseWhen,
} from "./homeBaseModel";
import { HomeBaseTop } from "./HomeBaseTop";
import {
  homeNativeSessionsKey,
  useHomeNativeSessionLists,
} from "./HomeNativeSessions";
import type { useCompanionHome } from "./useCompanionHome";

type Answerable = Pick<
  UseQueryResult<unknown>,
  "isError" | "isFetched" | "refetch"
>;
type OpenSession = (
  runtime: HarnessRuntimeFamily,
  session: HarnessSession,
) => void;
/** A part that could not be loaded: what to say, and how to ask again from
 *  its Try again. */
type FailedPart = { what: string; retry: (button: HTMLElement) => void };

const answered = (query: Answerable) => query.isFetched || query.isError;

/** No conversations yet, the same each time. */
const NO_CHANNELS: readonly Channel[] = [];

/** Whether a read failed and has not worked since: its error stands, or it
 *  is being read again after a first read that failed. The query forgets
 *  the error while a list it never read is read again; the line stays until
 *  a read works, so Try again never takes it away early (WP-68). */
const failing = (
  query:
    | Pick<
        UseQueryResult<unknown>,
        "errorUpdateCount" | "isError" | "isFetching" | "isPending"
      >
    | undefined,
) =>
  Boolean(
    query &&
      (query.isError ||
        (query.isPending && query.isFetching && query.errorUpdateCount > 0)),
  );

/** A read asked for and not answered yet: no rows and no failure, with a
 *  read under way (or waiting for the network). A read never asked (its
 *  query not enabled: Luca not set up, the window not seen) is idle, and is
 *  never late (WP-69 round 6). */
const asking = (
  query: Pick<UseQueryResult<unknown>, "fetchStatus" | "isPending"> | undefined,
) => Boolean(query?.isPending && query.fetchStatus !== "idle");

/** Whether a read asked for has gone eight seconds unanswered, counted from
 *  when Home opened or from when it was asked, whichever was later. Once late
 *  it stays late until the read answers or fails, through a Try again's new
 *  read, as In motion's line does (WP-69 round 6). */
function useLate(
  query: Pick<UseQueryResult<unknown>, "fetchStatus" | "isPending"> | undefined,
) {
  const waiting = asking(query);
  const done = Boolean(query && !query.isPending);
  const [late, setLate] = React.useState(false);
  React.useEffect(() => {
    if (done) setLate(false);
  }, [done]);
  React.useEffect(() => {
    if (!waiting || late) return;
    const timer = window.setTimeout(() => setLate(true), 8000);
    return () => window.clearTimeout(timer);
  }, [late, waiting]);
  return late && !done;
}

/** Home's parts that can say they could not be loaded, in their order down
 *  the page; the tools on this Mac are last, and have no rows. */
const PARTS = ["waiting", "away", "left-off", "motion", "mac"] as const;
type Part = (typeof PARTS)[number];

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Where focus goes when a Try again that works takes its line away: the
 *  first row of its part, else of the next part down the page with one,
 *  else the message bar; never the page itself (WP-68). */
function firstRowFrom(home: HTMLElement | null, part: Part) {
  for (const each of PARTS.slice(PARTS.indexOf(part))) {
    const row = home?.querySelector(`[data-part="${each}"] > ul > li`);
    const first = row?.querySelector<HTMLElement>(FOCUSABLE);
    if (first) return first;
  }
  return (
    home
      ?.closest(".pf-dashboard")
      ?.querySelector<HTMLElement>("[data-testid='message-input']") ?? null
  );
}

/** A part that could not be loaded, in its place: one quiet line. */
function Failed({ part }: { part: FailedPart }) {
  return (
    <p className="pf-home-base-failed" role="status">
      {part.what}{" "}
      <button
        className="pf-home-base-quiet"
        onClick={(event) => part.retry(event.currentTarget)}
        type="button"
      >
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

/** Polyphonic's own conversations, each named and marked exactly as the
 *  rail names and marks it: from the rail's own homes, gathered by the
 *  rail's own hooks (useRailHomes.ts), with its last message. */
function useConversations() {
  const query = useChannelsQuery();
  const identity = useIdentityQuery().data;
  const profile = useProfileQuery().data;
  const relayUrl = useCommunities().activeCommunity?.relayUrl;
  const primaryPubkey = useCanonicalLucaPubkey();
  // The rail's channels, as AppShell hands them to it: those you are in and
  // have not archived.
  const channels = React.useMemo(
    () =>
      (query.data ?? []).filter(
        (channel) => channel.isMember && channel.archivedAt === null,
      ),
    [query.data],
  );
  const agents = useRailAgents();
  const { chatListItems, projectCatalog, roomProjects } = useRailChats({
    channels,
    currentPubkey: identity?.pubkey,
    fallbackDisplayName: identity?.displayName,
    openChannelId: null,
    profileDisplayName: profile?.displayName,
    relayUrl,
  });
  const { homes } = useRailHomes({
    agents,
    items: chatListItems,
    primaryPubkey,
    projectByChannelId: roomProjects,
    projects: projectCatalog,
  });
  const list = React.useMemo(() => homeBaseConversations(homes), [homes]);
  return { list, query };
}

/**
 * The real Home (WP-66, slice 1), under the `home-base` preview override:
 * the day, the person's own Now as the headline (WP-67), the greeting and a
 * sentence composed from counts as its standfirst, then what is waiting on
 * you, where you left off and what is in motion, every row from the lists,
 * hooks and calls Needs you, Work in motion and All work already use. The
 * day, Now and the greeting show at once; the rest arrives together, at its
 * first answers (the five lists of asks among them) or after one second. A
 * part that failed says so in place. Since WP-69, what agents finished while
 * you were away, between Waiting on you and Where you left off. It shows no
 * drawing: the app has no source of them yet.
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
  const { goPulse } = useAppNavigation();
  const name = useProfileQuery().data?.displayName;
  const standing = useNeedsYouStanding();
  const needs = useNeedsYouItemsOf(standing);
  const followed = useFollowedNeedItems(standing.followed);
  const lists = useHomeNativeSessionLists(companion);
  const conversations = useConversations();
  const moving = tasks.filter(dashboardTaskInMotion);

  const claude = lists[0]?.data?.sessions;
  const codex = lists[1]?.data?.sessions;
  const places = React.useMemo(
    () =>
      homeBasePlaces({
        conversations: conversations.list,
        sessions: { claude_code: claude, codex },
      }),
    [claude, codex, conversations.list],
  );

  // A Try again pressed is kept until its line goes, which is when its read
  // has worked: focus then goes to the first row of its part, else on down
  // the page (firstRowFrom), unless it has gone somewhere else meanwhile
  // (WP-68).
  const pageRef = React.useRef<HTMLDivElement>(null);
  const pressed = React.useRef<{ button: HTMLElement; part: Part } | null>(
    null,
  );
  const again =
    (part: Part, read: () => void) =>
    (button: HTMLElement): void => {
      pressed.current = { button, part };
      read();
    };
  const askAgain = useAskAgain();
  React.useLayoutEffect(() => {
    const was = pressed.current;
    if (!was || was.button.isConnected) return;
    // While he was away, the line goes as soon as nothing has failed, and
    // the section comes back once both records have answered: focus waits
    // for it, so it lands on its first row (WP-69 round 3).
    if (was.part === "away" && awayHeld) return;
    pressed.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    firstRowFrom(pageRef.current, was.part)?.focus();
  });

  // A list still unanswered after eight seconds is shown as failed (WP-68),
  // the task list too (round 3).
  const [overdue, setOverdue] = React.useState(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setOverdue(true), 8000);
    return () => window.clearTimeout(timer);
  }, []);
  // Waiting on you comes once all five of its lists have answered or failed,
  // and the sentence once every list it counts has; a count that is not
  // known is never given (WP-68). What is in motion is counted only from a
  // read of the task list: a task's own news before it, or after a failed
  // read, is not a count of them all.
  const waiting = homeBaseWaiting(standing.standing, overdue);

  // The parts come together, Waiting on you with them, at the first answers
  // or after one second, and once come they stay: finding Luca's
  // conversation a moment later, whose sessions are then read too, never
  // takes them away again (WP-68). A list of asks slower than the second
  // comes after them, on its own.
  const [came, setCame] = React.useState(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setCame(true), 1000);
    return () => window.clearTimeout(timer);
  }, []);
  // After Home's own second, so nothing it sets comes between its eight
  // seconds and its one (the Home spec reads the second by that order).
  const tasksStanding = useQueryListStanding(ALL_RUNTIME_TASKS_KEY);
  // Where you left off and On this Mac say so too when a read they asked for
  // has not answered in eight seconds, with the words of a failed read
  // (round 6).
  const claudeLate = useLate(lists[0]);
  const codexLate = useLate(lists[1]);
  const listsLate = [claudeLate, codexLate];
  const conversationsLate = useLate(conversations.query);
  const macLate = useLate(connections);

  const unread: FailedPart[] = [
    ...(["claude_code", "codex"] as const).flatMap((runtime, index) =>
      failing(lists[index]) || listsLate[index]
        ? [
            {
              retry: again("left-off", () =>
                askAgain(homeNativeSessionsKey(runtime, companion), () =>
                  lists[index]?.refetch(),
                ),
              ),
              what: `${HARNESS_NAMES[runtime]} sessions could not be loaded.`,
            },
          ]
        : [],
    ),
    ...(failing(conversations.query) || conversationsLate
      ? [
          {
            retry: again("left-off", () =>
              askAgain(channelsQueryKey, () => conversations.query.refetch()),
            ),
            what: "Conversations could not be loaded.",
          },
        ]
      : []),
  ];

  const away = useHomeAway({
    channels: conversations.query.data ?? NO_CHANNELS,
    nameOf: needs.nameOf,
    overdue,
    roomOf: needs.roomOf,
    tasks,
    tasksStanding,
  });
  /** The away section is waiting for its records after a line went. */
  const awayHeld = away.open && !away.answered && !away.failed;
  const sessionsRead = Boolean(companion.channel && companion.ready);
  const sources = [taskQuery, connections, conversations.query];
  const arrived =
    came ||
    (waiting.known &&
      away.answered &&
      sources.every(answered) &&
      (!sessionsRead || lists.every(answered)));
  React.useEffect(() => {
    if (arrived) setCame(true);
  }, [arrived]);
  // He has looked: Home on screen in the front window, its sections drawn
  // and the story as it truly is, while he is here (WP-69).
  const looking = arrived && away.settled && away.story?.away === false;
  React.useEffect(() => {
    if (!looking) return;
    const look = () => {
      if (document.visibilityState === "visible" && document.hasFocus())
        homeAwayLooked();
    };
    look();
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [looking]);
  const sentence =
    arrived && waiting.known && (tasksStanding !== "unanswered" || overdue)
      ? homeBaseSentence(
          waiting.failed.length > 0
            ? null
            : needs.items.length + followed.length,
          tasksStanding === "answered" ? moving.length : null,
        )
      : null;
  const retryFailed = () => {
    for (const list of waiting.failed) standing.retry[list]();
  };

  const day = new Date(now);
  const greeting = homeBaseGreeting(day.getHours(), name);
  const mac = homeBaseOnThisMac(connections.data ?? []);
  return (
    <div
      className="pf-home-base"
      data-state="real"
      data-testid="home-base"
      ref={pageRef}
    >
      <HomeBaseTop
        day={day.toLocaleDateString(undefined, {
          weekday: "long",
          month: "long",
          day: "numeric",
        })}
        nowKey={nowKey}
        standfirst={
          <>
            {greeting}
            {sentence ? (
              <>
                {" "}
                <span className="pf-home-base-sentence">{sentence}</span>
              </>
            ) : null}
          </>
        }
      />
      {arrived ? (
        <>
          {waiting.known ? (
            <Waiting
              failed={
                waiting.failed.length > 0 ? again("waiting", retryFailed) : null
              }
              followed={followed}
              needs={needs}
              page={pageRef}
            />
          ) : null}
          {away.open && (away.answered || away.failed) && away.story ? (
            <Away
              failed={
                away.failed
                  ? again("away", () =>
                      away.retry(() =>
                        askAgain(ALL_RUNTIME_TASKS_KEY, () =>
                          taskQuery.refetch(),
                        ),
                      ),
                    )
                  : null
              }
              now={now}
              openTask={openTask}
              rows={away.rows}
              since={away.story.since}
              talk={away.talk}
            />
          ) : null}
          <LeftOff
            now={now}
            openSession={openSession}
            places={places}
            unread={unread}
          />
          <Motion
            failed={
              // As the sentence reads it: a task's own news after a failed
              // read is no read of the list, so the line stays (WP-68); and
              // a list not answered in eight seconds is as one that failed,
              // until its read answers (round 3).
              tasksStanding === "failed" ||
              (tasksStanding === "unanswered" && overdue)
                ? {
                    retry: again("motion", () =>
                      askAgain(ALL_RUNTIME_TASKS_KEY, () =>
                        taskQuery.refetch(),
                      ),
                    ),
                    what: "Your tasks could not be loaded.",
                  }
                : null
            }
            moving={moving}
            now={now}
            onAllWork={onAllWork}
            openTask={openTask}
          />
          {failing(connections) || macLate ? (
            <Failed
              part={{
                retry: again("mac", () =>
                  askAgain(runtimeConnectionsQueryKey, () =>
                    connections.refetch(),
                  ),
                ),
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
          <p className="pf-home-base-mac">
            <PlaceAskLink onClick={() => void goPulse()}>
              Activity &amp; signed record
            </PlaceAskLink>
          </p>
        </>
      ) : null}
    </div>
  );
}

/** Waiting on you: Needs you's own rows, at most five, each answered here
 *  exactly as there; then how many more, which opens Needs you; and, when a
 *  list of them could not be loaded, one line that says so, whose Try again
 *  reads only the lists that failed (WP-68). */
function Waiting({
  failed,
  followed,
  needs,
  page,
}: {
  /** Reads again the lists that failed, when any did. */
  failed: FailedPart["retry"] | null;
  followed: readonly FollowedNeedItem[];
  needs: ReturnType<typeof useNeedsYouItemsOf>;
  /** Home itself, to find what follows this section. */
  page: React.RefObject<HTMLElement | null>;
}) {
  const { goNeedsYou } = useAppNavigation();
  const {
    more,
    shownFollowed,
    shownItems: shown,
  } = homeBaseWaitingSlice(needs.items, followed, 5);
  // An answered ask leaves while it holds focus: focus moves to the next.
  const keys = React.useMemo(() => shown.map((item) => item.key), [shown]);
  // After the last, it goes on down the page: to the first row of the next
  // section, or to the message bar when none follows; never to the page
  // itself. Looked for when it is needed, as the page is then.
  const after = React.useMemo<React.RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const home = page.current;
        return (
          home?.querySelector<HTMLElement>(
            ".pf-home-base-section .pf-home-base-open",
          ) ??
          home
            ?.closest(".pf-dashboard")
            ?.querySelector<HTMLElement>("[data-testid='message-input']") ??
          null
        );
      },
    }),
    [page],
  );
  const { listRef, onFocus } = useAskFocusHandoff(keys, after);
  // A long name is cut (homeBase.css); the whole of it shows on hover. The
  // row (PlaceAskRow) titles only its ask, so its name is titled here.
  React.useLayoutEffect(() => {
    for (const name of listRef.current?.querySelectorAll<HTMLElement>(
      ".luca-place-row-summary",
    ) ?? [])
      name.title = name.textContent ?? "";
  });
  // A project answered here leaves Needs you's own line in its row's place,
  // until it is closed or you leave the page, as in Needs you; it no longer
  // waits, so it is never counted. The line holds its place between its
  // neighbours: it remembers the rows that were above its row, and sits
  // after the last of them still here, so it moves up with them as rows
  // above it leave (first, when none is left).
  const [answeredHere, setAnsweredHere] = React.useState<
    readonly { requestId: string; above: readonly string[] }[]
  >([]);
  const onAnswered = (requestId: string) => {
    const at = keys.indexOf(`project:${requestId}`);
    setAnsweredHere((current) => [
      ...current,
      { above: at < 0 ? keys : keys.slice(0, at), requestId },
    ]);
  };
  const answeredIds = React.useMemo(
    () => answeredHere.map((each) => each.requestId),
    [answeredHere],
  );
  const settled = useSettledProjectRequests(answeredIds);
  if (
    shown.length + shownFollowed.length + settled.lines.length === 0 &&
    !failed
  )
    return null;
  // A line stands where its own row stood, so a line made later from a row
  // below it follows it.
  const standing = answeredHere.filter(({ requestId }) =>
    settled.lines.some((line) => line.requestId === requestId),
  );
  const here = new Set([
    ...keys,
    ...standing.map(({ requestId }) => `project:${requestId}`),
  ]);
  const linesAfter = new Map<string | null, string[]>();
  for (const { above, requestId } of standing) {
    const anchor = [...above].reverse().find((key) => here.has(key)) ?? null;
    linesAfter.set(anchor, [...(linesAfter.get(anchor) ?? []), requestId]);
  }
  const rows: React.ReactNode[] = [];
  const placeLines = (anchor: string | null) => {
    for (const requestId of linesAfter.get(anchor) ?? []) {
      const line = settled.lines.find((each) => each.requestId === requestId);
      if (!line) continue;
      rows.push(
        <li className="pf-home-base-settled" key={`settled:${requestId}`}>
          <ProjectProposalSettled
            line={line}
            onDismiss={() => settled.dismiss(requestId)}
            onPage
          />
        </li>,
      );
      placeLines(`project:${requestId}`);
    }
  };
  placeLines(null);
  for (const item of shown) {
    rows.push(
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
        onAnswered={onAnswered}
        projectSourceIds={needs.sourceIdsOf(item.conversationId)}
        summary={needs.nameOf(item.askedBy)}
      />,
    );
    placeLines(item.key);
  }
  for (const item of shownFollowed)
    rows.push(
      <FollowedNeedRow
        item={item}
        key={item.task.taskId}
        nameOf={needs.nameOf}
      />,
    );
  return (
    <Section
      label="Waiting on you"
      list={{ className: "pf-home-base-asks", onFocus, ref: listRef }}
      part="waiting"
      more={
        <>
          {more > 0 ? (
            <More onClick={() => void goNeedsYou()}>
              {more} more in Needs you
            </More>
          ) : null}
          {failed ? (
            <Failed
              part={{
                retry: failed,
                what: "Some of what's waiting could not be loaded.",
              }}
            />
          ) : null}
        </>
      }
    >
      {rows}
    </Section>
  );
}

/** While you were away (WP-69): the work agents finished or changed since he
 *  was last here, newest first, five at most, then how many more, which
 *  opens All activity; then one quiet line counting what was said, each room
 *  named in it opening that room (round 2). Each row opens its thing. No
 *  colour for failure: the words say it. A record that could not be read
 *  leaves only its line. */
function Away({
  failed,
  now,
  openTask,
  rows,
  since,
  talk,
}: {
  failed: FailedPart["retry"] | null;
  now: number;
  openTask: (task: RuntimeTaskProjection) => void;
  rows: readonly HomeBaseAwayRow[];
  since: number;
  talk: HomeBaseAwayTalk;
}) {
  const { goChannel, goPulse, openSearchHit } = useAppNavigation();
  const said = homeBaseTalkLine(talk);
  if (!failed && rows.length === 0 && !said) return null;
  const open = (row: HomeBaseAwayRow) => {
    if (row.kind === "task") openTask(row.task);
    else if (row.line.hit) void openSearchHit(row.line.hit);
  };
  return (
    <Section
      aside={homeBaseSince(since, now)}
      label="While you were away"
      more={
        failed ? (
          <Failed
            part={{
              retry: failed,
              what: "What happened while you were away could not be loaded.",
            }}
          />
        ) : (
          <>
            {rows.length > 5 ? (
              <More onClick={() => void goPulse()}>
                and {rows.length - 5} more
              </More>
            ) : null}
            {said ? (
              <p className="pf-home-base-talk">
                {said.map((part) =>
                  typeof part === "string" ? (
                    part
                  ) : (
                    <PlaceAskLink
                      key={part.id}
                      onClick={() => void goChannel(part.id)}
                    >
                      {part.name}
                    </PlaceAskLink>
                  ),
                )}
              </p>
            ) : null}
          </>
        )
      }
      part="away"
    >
      {failed
        ? null
        : rows.slice(0, 5).map((row) => {
            const when = homeBaseWhen(row.at, now);
            return (
              <li
                className="pf-home-base-row"
                data-away={row.kind}
                data-wrap=""
                key={row.key}
              >
                <button
                  aria-label={[row.sentence, row.about, when]
                    .filter(Boolean)
                    .join(", ")}
                  className="pf-home-base-open"
                  disabled={row.kind === "record" && !row.line.hit}
                  onClick={() => open(row)}
                  type="button"
                >
                  <Face mark={{ kind: "agent", key: row.who }} />
                  <span className="pf-home-base-words">
                    <span className="pf-home-base-lead">{row.sentence}</span>
                    {row.about ? (
                      <span className="pf-home-base-rest">{row.about}</span>
                    ) : null}
                  </span>
                  <span className="pf-home-base-time">{when}</span>
                </button>
              </li>
            );
          })}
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
      part="left-off"
    >
      {(all ? places : places.slice(0, 3)).map((place, index) => {
        const when = dashboardTaskTime(new Date(place.at).toISOString(), now);
        const row =
          place.kind === "session"
            ? {
                label: `Pick up ${place.name}, in ${HARNESS_NAMES[place.runtime]}, ${when}`,
                mark: { kind: "app", runtimeId: place.runtime } as const,
                name: place.name,
                open: () => openSession(place.runtime, place.session),
              }
            : {
                label: `Pick up ${place.conversation.name}, ${when}`,
                mark: place.conversation.mark,
                name: place.conversation.name,
                open: () => void goChannel(place.conversation.channelId),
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
                <span className="pf-home-base-lead" title={row.name}>
                  {row.name}
                </span>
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

/** Where a task stopped from Home keeps its receipt: the list of all tasks
 *  Home reads. */
const allTasks = () => ALL_RUNTIME_TASKS_KEY;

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
  const { stop, stopping } = useStopRuntimeTask(allTasks);
  const cards = useOpenCards();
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
      part="motion"
    >
      {moving.slice(0, 5).map((task) => {
        const harness = HARNESS_NAMES[task.runtimeFamily];
        const started = Date.parse(task.startedAt);
        const elapsed = Number.isFinite(started)
          ? managedElapsedReadout(Math.max(0, now - started))
          : null;
        // Only a task that is not plainly working says what it is doing;
        // what wants the person always does (WP-80).
        const words = runtimeTaskWords(task, {
          needsYou: taskNeedsYou(task, cards),
        });
        const shown =
          words && !(task.state === "active" && words.tone !== "asks")
            ? words
            : null;
        const word = shown?.word ?? null;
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
                {shown ? (
                  <FollowedTag
                    form="word"
                    className="pf-home-base-rest"
                    words={shown}
                  />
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
                  onClick={() => stop(task)}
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
