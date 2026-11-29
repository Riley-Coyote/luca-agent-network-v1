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

/** The longest of Home's sentences (the words for a failure, and a count of
 *  five letters), which its line keeps room for from the first paint
 *  (WP-68). */
export const HOME_BASE_LONGEST_SENTENCE = homeBaseSentence(null, 7);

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

/** A place you left off: a harness session (by its folder alone) or a
 *  conversation. */
export type HomeBasePlace =
  | {
      kind: "session";
      key: string;
      at: number;
      runtime: HarnessRuntimeFamily;
      folder: string;
      /** To open it by; nothing of it but the folder is ever drawn. */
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
 * each conversation by its last message. A session is named by its folder
 * alone: the native list's own title is its id ("Claude Code session
 * 1a2b3c4d"), and the Brain-connected list names its files by ids of its own,
 * so no title there is known to be this session's (WP-66 round 2, decision 2).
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
      // A session with no time cannot say when you left it.
      const at = Date.parse(session.updatedAt ?? "");
      const seen = newest.get(session.workingFolder);
      if (!Number.isFinite(at) || (seen && seen.at >= at)) continue;
      newest.set(session.workingFolder, {
        at,
        folder: session.workspace,
        key: `${runtime}:${session.workingFolder}`,
        kind: "session",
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
