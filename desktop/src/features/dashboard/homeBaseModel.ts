import type { ActivityRecordLine } from "@/app/shell/placeRails/activityRecordLine";
import type { NeedsYouList } from "@/app/shell/placeRails/useNeedsYou";
import { resolveIdentityDisplayName } from "@/features/profile/lib/identity";
import {
  type RailHome,
  type RailHomes,
  railHomeList,
} from "@/features/sidebar/lib/railHomes";
import type {
  HarnessRuntimeFamily,
  HarnessSession,
} from "@/shared/api/tauriHarnessDashboard";
import type { RuntimeConnectionStatusV1 } from "@/shared/api/tauriMcp";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import type { Channel } from "@/shared/api/types";
import {
  KIND_FORUM_COMMENT,
  KIND_FORUM_POST,
  KIND_GIT_ISSUE,
  KIND_GIT_PATCH,
  KIND_GIT_PULL_REQUEST,
  KIND_GIT_STATUS_CLOSED,
  KIND_GIT_STATUS_MERGED,
  KIND_GIT_STATUS_OPEN,
  KIND_JOB_ERROR,
  KIND_JOB_RESULT,
  KIND_STREAM_MESSAGE,
  KIND_STREAM_MESSAGE_V2,
} from "@/shared/constants/kinds";
import type { ListStanding } from "@/shared/lib/listStanding";

/**
 * The top of the real Home (WP-66) as pure functions, so every wording and
 * every rule is unit-tested under node: the greeting, the sentence, where you
 * left off and what is on this Mac.
 */

/**
 * A row's face. Each agent wears its own mark, drawn from its key the way the
 * rail draws it (the sample's Luca from the app's own key for Luca); an app
 * wears its maker's mark; a project or a room the rail's line drawing; a
 * person the app's own mark for a person.
 */
export type HomeBaseMark =
  | { kind: "luca" }
  | { kind: "agent"; key: string }
  | { kind: "app"; runtimeId: HarnessRuntimeFamily }
  | { kind: "icon"; icon: "project" | "room" | "person" };

/** The greeting for the hour (0 to 23): morning from 5:00, afternoon from
 *  12:00, evening from 17:00 to 4:59. With no name, the hour's words alone. */
export function homeBaseGreeting(hour: number, name?: string | null): string {
  const part =
    hour >= 5 && hour < 12
      ? "morning"
      : hour >= 12 && hour < 17
        ? "afternoon"
        : "evening";
  const who = name?.trim();
  return who ? `Good ${part}, ${who}.` : `Good ${part}.`;
}

const WORDS = "Two Three Four Five Six Seven Eight Nine Ten".split(" ");

/** How many, opening a sentence: a word from two to ten, figures above. */
const many = (count: number) => WORDS[count - 2] ?? String(count);

/** The sentence under the greeting, composed from what waits on you and
 *  what is in motion (queued, working, stopping or handed off: the section
 *  below counts the same). A count that is not known is `null` (WP-68): then
 *  it gives no number for what waits, and leaves out what is in motion,
 *  which In motion says itself. */
export function homeBaseSentence(
  waiting: number | null,
  moving: number | null,
): string {
  const waits =
    waiting === null
      ? "Not everything waiting on you could be loaded."
      : waiting <= 0
        ? "Nothing is waiting on you."
        : waiting === 1
          ? "One thing is waiting on you."
          : `${many(waiting)} things are waiting on you.`;
  if (moving === null || moving <= 0) return waits;
  return `${waits} ${moving === 1 ? "One task is in motion." : `${many(moving)} tasks are in motion.`}`;
}

/** The five lists of what waits on you, in the order a person meets them. */
const WAITING_LISTS: readonly NeedsYouList[] = [
  "permissions",
  "questions",
  "proposals",
  "projects",
  "paused",
];

/** Whether what waits on you is known (WP-68): every list has answered or
 *  failed, one still unanswered when the wait is over counting as failed;
 *  and which failed, to say so and to read only those again. */
export function homeBaseWaiting(
  standing: Readonly<Record<NeedsYouList, ListStanding>>,
  overdue: boolean,
): { known: boolean; failed: NeedsYouList[] } {
  return {
    failed: WAITING_LISTS.filter(
      (list) =>
        standing[list] === "failed" ||
        (overdue && standing[list] === "unanswered"),
    ),
    known:
      overdue || WAITING_LISTS.every((list) => standing[list] !== "unanswered"),
  };
}

/**
 * Split what is waiting on you into the rows shown on Home (at most `limit`,
 * Polyphonic's own asks first and followed external sessions in any remaining
 * slots, matching Needs you's order) and how many more wait in Needs you.
 */
export function homeBaseWaitingSlice<T, F>(
  items: readonly T[],
  followed: readonly F[],
  limit = 5,
): {
  shownItems: T[];
  shownFollowed: F[];
  total: number;
  more: number;
} {
  const shownItems = items.slice(0, limit);
  const shownFollowed = followed.slice(
    0,
    Math.max(0, limit - shownItems.length),
  );
  const total = items.length + followed.length;
  return {
    more: Math.max(0, total - shownItems.length - shownFollowed.length),
    shownFollowed,
    shownItems,
    total,
  };
}

/** One of Polyphonic's own conversations, as the rail names and marks it. */
export type HomeBaseConversation = {
  channelId: string;
  name: string;
  mark: HomeBaseMark;
  lastMessageAt: string;
};

/** A home's mark, as the rail marks it (ShellRail's homeFace): an agent's
 *  own, a project's folder, a room's #. The rail draws no person; a person
 *  wears the app's mark for a person, never a room's. */
function homeMark(home: RailHome): HomeBaseMark {
  if (home.pubkey && (home.kind === "luca" || home.kind === "agent"))
    return { kind: "agent", key: home.pubkey };
  return {
    kind: "icon",
    icon:
      home.kind === "project"
        ? "project"
        : home.kind === "person"
          ? "person"
          : "room",
  };
}

/** A person's name as the app reads it: theirs, or the app's word for a
 *  person with no name ("Person") when all that names them is their key or
 *  the start of it, never a piece of a key. */
function personName(name: string, pubkey: string | null) {
  const words = name.trim().toLowerCase();
  const keyPiece =
    /^[0-9a-f]{8,}$/.test(words) &&
    Boolean(pubkey?.toLowerCase().startsWith(words));
  return resolveIdentityDisplayName({
    fallbackName: keyPiece ? null : name,
    pubkey,
  });
}

/**
 * Every conversation anything has been said in, from the rail's own homes
 * (useRailHomes), in the rail's order: each named and marked exactly as the
 * rail names and marks it (a home's own conversation by the home's name, any
 * other by its own), except where the rail draws none: a person, whose name
 * and mark are a person's.
 */
export function homeBaseConversations(
  homes: RailHomes,
): HomeBaseConversation[] {
  return railHomeList(homes).flatMap((home) => {
    const mark = homeMark(home);
    return [home.main, ...home.sessions].flatMap(
      (chat): HomeBaseConversation[] => {
        const lastMessageAt = chat?.channel.lastMessageAt;
        if (!chat || !lastMessageAt) return [];
        const name = chat === home.main ? home.name : chat.label;
        return [
          {
            channelId: chat.channel.id,
            lastMessageAt,
            mark,
            name: home.kind === "person" ? personName(name, home.pubkey) : name,
          },
        ];
      },
    );
  });
}

/** A place you left off: a harness session (by its own title, else its
 *  folder) or a conversation. */
export type HomeBasePlace =
  | {
      kind: "session";
      key: string;
      at: number;
      runtime: HarnessRuntimeFamily;
      folder: string;
      /** What the row is called: the session's own title when its app gave
       *  it one, else its folder. */
      name: string;
      /** To open it by; nothing of it but its name is ever drawn. */
      session: HarnessSession;
    }
  | {
      kind: "conversation";
      key: string;
      at: number;
      conversation: HomeBaseConversation;
    };

/**
 * Where you left off, newest first, at most `limit`: one row per folder and
 * harness (the newest session wins, so one folder cannot fill the list), and
 * each conversation by its last message. A session is named by the title its
 * own app gave it (`titled`); without one, by its folder, since the list's
 * made-up label is an id ("Claude Code session 1a2b3c4d"). A program's
 * one-shot runs (`automated`) are not places you left off.
 */
export function homeBasePlaces({
  conversations,
  limit = 10,
  sessions,
}: {
  conversations: readonly HomeBaseConversation[];
  limit?: number;
  sessions: Partial<Record<HarnessRuntimeFamily, readonly HarnessSession[]>>;
}): HomeBasePlace[] {
  const places: HomeBasePlace[] = [];
  for (const runtime of ["claude_code", "codex"] as const) {
    const newest = new Map<string, HomeBasePlace>();
    for (const session of sessions[runtime] ?? []) {
      if (session.automated) continue;
      // A session with no time cannot say when you left it.
      const at = Date.parse(session.updatedAt ?? "");
      const seen = newest.get(session.workingFolder);
      if (!Number.isFinite(at) || (seen && seen.at >= at)) continue;
      newest.set(session.workingFolder, {
        at,
        folder: session.workspace,
        key: `${runtime}:${session.workingFolder}`,
        kind: "session",
        name: session.titled ? session.title : session.workspace,
        runtime,
        session,
      });
    }
    places.push(...newest.values());
  }
  for (const conversation of conversations) {
    const at = Date.parse(conversation.lastMessageAt);
    if (Number.isFinite(at))
      places.push({
        at,
        conversation,
        key: `conversation:${conversation.channelId}`,
        kind: "conversation",
      });
  }
  return places
    .sort((a, b) => b.at - a.at || a.key.localeCompare(b.key))
    .slice(0, limit);
}

/** On this Mac: every harness the tool check reports ready, and every one
 *  it found that needs a sign-in, by their own names in the check's order. */
export function homeBaseOnThisMac(
  statuses: readonly RuntimeConnectionStatusV1[],
) {
  return {
    ready: statuses
      .filter(
        (status) =>
          status.readiness === "ready" &&
          (status.authentication === "ready" ||
            status.authentication === "not_applicable"),
      )
      .map((status) => status.label),
    signIn: statuses
      .filter(
        (status) =>
          Boolean(status.executable?.trim()) &&
          status.authentication === "required",
      )
      .map((status) => status.label),
  };
}

/** Now is one line of at most this many characters. */
export const HOME_BASE_NOW_LIMIT = 80;

/** Over this many characters, Now steps down one size on the app's ramp. */
export const HOME_BASE_NOW_LONG = 48;

/** Now as it is kept: one line, every run of spaces or line breaks one
 *  space, nothing before or after, at most 80 characters. Empty is none. */
export function homeBaseNowText(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, HOME_BASE_NOW_LIMIT)
    .trimEnd();
}

/**
 * The line under a drawing: who drew it, and when, by the day's name within
 * six days (`on Saturday`) and by its date beyond (`on October 25`). `when`
 * is the day it was drawn, `YYYY-MM-DD`, read on the reader's own calendar.
 * Null when there is no name or `when` is not a day.
 */
export function homeBaseDrewOn(
  by: string,
  when: string,
  now: number,
): string | null {
  const who = by.trim();
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(when);
  if (!who || !parts) return null;
  const [year, month, date] = parts.slice(1).map(Number);
  const day = new Date(year, month - 1, date);
  if (day.getMonth() !== month - 1 || day.getDate() !== date) return null;
  const today = new Date(now);
  const midnight = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate(),
  );
  // Rounded, so a day an hour short or long (the clocks changing) is a day.
  const ago = Math.round((midnight.getTime() - day.getTime()) / 86_400_000);
  const on =
    ago >= 0 && ago <= 6
      ? day.toLocaleDateString(undefined, { weekday: "long" })
      : day.toLocaleDateString(undefined, { month: "long", day: "numeric" });
  return `${who} drew this on ${on}.`;
}

/** A time of day as Home says it, in the reader's own clock: "6:12 pm". */
function clock(at: number) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  })
    .format(at)
    .toLocaleLowerCase();
}

/** When something was, from `now`: the time today; `yesterday, 6:12 pm`;
 *  `Friday, 6:12 pm` within six days; then `Nov 21`. Days are counted on the
 *  reader's own calendar. */
export function homeBaseWhen(at: number, now: number): string {
  const day = new Date(at);
  const today = new Date(now);
  const midnight = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // Rounded, so a day an hour short or long (the clocks changing) is a day.
  const ago = Math.round((midnight(today) - midnight(day)) / 86_400_000);
  if (ago <= 0) return clock(at);
  if (ago === 1) return `yesterday, ${clock(at)}`;
  if (ago <= 6)
    return `${day.toLocaleDateString(undefined, { weekday: "long" })}, ${clock(at)}`;
  return day.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The quiet time beside "While you were away": `since 6:12 pm`. */
export function homeBaseSince(since: number, now: number): string {
  return `since ${homeBaseWhen(since, now)}`;
}

/** A task's title cut this long, as All activity cuts what it names. */
const TITLE_MAX = 96;

/** A task's title in curly quotes, as Waiting on you quotes a name; a long
 *  one is cut with an ellipsis inside the quotes. */
function quoted(title: string) {
  const words = title.trim();
  const cut =
    words.length <= TITLE_MAX ? words : `${words.slice(0, TITLE_MAX - 1)}…`;
  return `“${cut}”`;
}

/** A task's ending in words, by who ran it: finished, could not finish (it
 *  failed or was cut short), or was stopped; null while it has not ended. */
export function homeBaseTaskEnded(
  task: Pick<RuntimeTaskProjection, "state" | "summary">,
  name: string,
): string | null {
  const title = quoted(task.summary);
  switch (task.state) {
    case "succeeded":
      return `${name} finished ${title}`;
    case "failed":
    case "interrupted":
      return `${name} could not finish ${title}`;
    case "stopped":
      return `${title} was stopped`;
    default:
      return null;
  }
}

/** Signed items that are a piece of work changing state (WP-69 round 2):
 *  each is a row. */
const AWAY_WORK: ReadonlySet<number> = new Set([
  KIND_GIT_PATCH,
  KIND_GIT_PULL_REQUEST,
  KIND_GIT_ISSUE,
  KIND_GIT_STATUS_OPEN,
  KIND_GIT_STATUS_MERGED,
  KIND_GIT_STATUS_CLOSED,
  KIND_FORUM_POST,
  KIND_JOB_RESULT,
  KIND_JOB_ERROR,
]);

/** Signed items that are talk: counted in one line, never listed. */
const AWAY_TALK: ReadonlySet<number> = new Set([
  KIND_STREAM_MESSAGE,
  KIND_STREAM_MESSAGE_V2,
  KIND_FORUM_COMMENT,
]);

/** What a signed item is to the story: work (a row), talk (counted), or
 *  nothing (an edit, a reaction, a deletion, an accepted job, a kind All
 *  activity can only name by its number). */
export function homeBaseAwayKind(kind: number): "work" | "talk" | null {
  if (AWAY_WORK.has(kind)) return "work";
  if (AWAY_TALK.has(kind)) return "talk";
  return null;
}

/** A signed item as All activity says it, by its own key, with its kind and
 *  its room (null without one; a room's name is empty while unknown). */
export type HomeBaseAwayLine = ActivityRecordLine & {
  key: string;
  kind: number;
  room: { id: string; name: string } | null;
};

/** One thing that happened while he was away: a task that ended, or a
 *  signed piece of work; the agent's key, its sentence, and the one line
 *  under it. */
export type HomeBaseAwayRow = {
  key: string;
  at: number;
  who: string;
  sentence: string;
  about: string | null;
} & (
  | { kind: "task"; task: RuntimeTaskProjection }
  | { kind: "record"; line: HomeBaseAwayLine }
);

/** A room the messages line names, which opens it. */
export type HomeBaseAwayRoom = { id: string; name: string };

/** What was said while he was away: how many messages, the rooms it names
 *  (three at most, newest first) and how many more rooms there were. */
export type HomeBaseAwayTalk = {
  count: number;
  rooms: HomeBaseAwayRoom[];
  moreRooms: number;
};

/** The rooms the messages line names at most. */
const ROOMS_NAMED = 3;

/**
 * While you were away (WP-69, round 2): each task that ended and each signed
 * piece of work, as rows; and the talk, counted. Only what is not his own,
 * after `since` and, once he is back, no later than `until` (`null` while he
 * is away: the story is open). Rows newest first. A task stands for itself;
 * All activity's own lines about tasks are not read here, only its signed
 * items. Nothing still running and nothing waiting on him is ever one: a
 * task that has not ended has no ending to tell.
 */
export function homeBaseAway({
  lines,
  nameOf,
  owner,
  since,
  tasks,
  until,
}: {
  lines: readonly HomeBaseAwayLine[];
  nameOf: (pubkey: string) => string;
  owner: string | null;
  since: number;
  tasks: readonly RuntimeTaskProjection[];
  until: number | null;
}): { rows: HomeBaseAwayRow[]; talk: HomeBaseAwayTalk } {
  const within = (at: number) =>
    Number.isFinite(at) && at > since && (until === null || at <= until);
  const rows: HomeBaseAwayRow[] = [];
  for (const task of tasks) {
    const at = Date.parse(task.completedAt ?? task.updatedAt);
    const who = task.residentPubkey.toLowerCase();
    const sentence = homeBaseTaskEnded(task, nameOf(who));
    if (!sentence || !within(at)) continue;
    rows.push({
      about: null,
      at,
      key: `task:${task.taskId}`,
      kind: "task",
      sentence,
      task,
      who,
    });
  }
  const said: HomeBaseAwayLine[] = [];
  for (const line of lines) {
    if (!within(line.at) || line.author === owner?.toLowerCase()) continue;
    const kind = homeBaseAwayKind(line.kind);
    if (kind === "talk") said.push(line);
    if (kind !== "work") continue;
    rows.push({
      about: line.summary ?? null,
      at: line.at,
      key: line.key,
      kind: "record",
      line,
      sentence: line.title,
      who: line.author,
    });
  }
  // The rooms by their newest message; a room with no name is counted in
  // the number and named nowhere.
  const rooms: HomeBaseAwayRoom[] = [];
  for (const line of [...said].sort(
    (a, b) => b.at - a.at || a.key.localeCompare(b.key),
  )) {
    const room = line.room;
    if (!room?.name || rooms.some((known) => known.id === room.id)) continue;
    rooms.push({ id: room.id, name: room.name });
  }
  return {
    rows: rows.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key)),
    talk: {
      count: said.length,
      moreRooms: Math.max(0, rooms.length - ROOMS_NAMED),
      rooms: rooms.slice(0, ROOMS_NAMED),
    },
  };
}

/**
 * A conversation's name in the messages line (WP-69 round 3): a chat
 * between him and one agent is `your chat with Luca`, as a person would say
 * it; any other keeps its own name. Told from what Home already holds: the
 * conversation (direct, and who is in it), who he is, and his agents.
 */
export function homeBaseRoomName({
  agents,
  channel,
  name,
  nameOf,
  owner,
}: {
  /** His agents' keys, lowercase. */
  agents: ReadonlySet<string>;
  channel:
    | Pick<Channel, "channelType" | "memberPubkeys" | "participantPubkeys">
    | undefined;
  /** The conversation's own name, as the side conversations name it. */
  name: string;
  nameOf: (pubkey: string) => string;
  owner: string | null;
}): string {
  if (channel?.channelType !== "dm" || !owner) return name;
  const people = channel.participantPubkeys.length
    ? channel.participantPubkeys
    : channel.memberPubkeys;
  const keys = new Set(people.map((key) => key.toLowerCase()));
  if (!keys.has(owner.toLowerCase())) return name;
  keys.delete(owner.toLowerCase());
  const [other] = [...keys];
  if (keys.size !== 1 || !other || !agents.has(other)) return name;
  return `your chat with ${nameOf(other)}`;
}

/**
 * The messages line in its parts, the rooms as themselves so each can open:
 * `5 messages in design, engineering and general`; `1 message in design`;
 * `9 messages in a, b, c and 2 others`; `5 messages` when no room can be
 * named. Null when nothing was said.
 */
export function homeBaseTalkLine(
  talk: HomeBaseAwayTalk,
): (string | HomeBaseAwayRoom)[] | null {
  if (talk.count === 0) return null;
  const parts: (string | HomeBaseAwayRoom)[] = [
    `${talk.count} ${talk.count === 1 ? "message" : "messages"}`,
  ];
  if (talk.rooms.length === 0) return parts;
  const named: (string | HomeBaseAwayRoom)[] = [...talk.rooms];
  if (talk.moreRooms > 0)
    named.push(
      `${talk.moreRooms} ${talk.moreRooms === 1 ? "other" : "others"}`,
    );
  parts.push(" in ");
  named.forEach((item, at) => {
    if (at > 0) parts.push(at === named.length - 1 ? " and " : ", ");
    parts.push(item);
  });
  return parts;
}
