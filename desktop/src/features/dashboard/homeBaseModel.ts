import type {
  HarnessRuntimeFamily,
  HarnessSession,
} from "@/shared/api/tauriHarnessDashboard";
import type { RuntimeConnectionStatusV1 } from "@/shared/api/tauriMcp";
import type { ConnectedRuntimeSession } from "@/shared/api/tauriRuntimeSessions";

/**
 * The top of the real Home (WP-66) as pure functions, so every wording and
 * every rule is unit-tested under node: the greeting, the sentence, where you
 * left off and what is on this Mac.
 */

/**
 * A row's face. Each agent wears its own mark, drawn from its key the way the
 * rail draws it (the sample's Luca from the app's own key for Luca); an app
 * wears its maker's mark; a project or a room the rail's line drawing.
 */
export type HomeBaseMark =
  | { kind: "luca" }
  | { kind: "agent"; key: string }
  | { kind: "app"; runtimeId: HarnessRuntimeFamily }
  | { kind: "icon"; icon: "project" | "room" };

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
 *  what is running. */
export function homeBaseSentence(waiting: number, running: number): string {
  const waits =
    waiting <= 0
      ? "Nothing is waiting on you."
      : waiting === 1
        ? "One thing is waiting on you."
        : `${many(waiting)} things are waiting on you.`;
  if (running <= 0) return waits;
  return `${waits} ${running === 1 ? "One task is running." : `${many(running)} tasks are running.`}`;
}

/** One of Polyphonic's own conversations, as the rail names and marks it. */
export type HomeBaseConversation = {
  channelId: string;
  name: string;
  mark: HomeBaseMark;
  lastMessageAt: string;
};

/** A place you left off: a harness session (by its folder, with its real
 *  title or none) or a conversation. */
export type HomeBasePlace =
  | {
      kind: "session";
      key: string;
      at: number;
      runtime: HarnessRuntimeFamily;
      folder: string;
      title: string | null;
      /** To open it by; nothing of it but the folder is ever drawn. */
      session: HarnessSession;
    }
  | {
      kind: "conversation";
      key: string;
      at: number;
      conversation: HomeBaseConversation;
    };

const second = (ms: number) => Math.floor(ms / 1000);

/** The label the native list makes from a session's id ("Claude Code
 *  session 1a2b3c4d"): never a title. */
const ID_LABEL = /^(claude code|codex) session [0-9a-f]{8}$/i;

/**
 * The Brain-connected list's titles, by the second a session's file last
 * changed. The two lists name the same files by different ids, so the second
 * is what they share; a title is taken only where exactly one session on each
 * side changed in that second.
 */
function titlesBySecond(
  listed: readonly HarnessSession[],
  connected: readonly ConnectedRuntimeSession[],
) {
  const seconds = (times: readonly (string | null)[]) => {
    const counts = new Map<number, number>();
    for (const at of times.map((time) => Date.parse(time ?? "")))
      if (Number.isFinite(at))
        counts.set(second(at), (counts.get(second(at)) ?? 0) + 1);
    return counts;
  };
  const ours = seconds(listed.map((session) => session.updatedAt));
  const theirs = seconds(connected.map((session) => session.updatedAt));
  const titles = new Map<number, string>();
  for (const session of connected) {
    const at = second(Date.parse(session.updatedAt ?? ""));
    const title = session.title.trim();
    if (title && !ID_LABEL.test(title) && ours.get(at) === 1)
      if (theirs.get(at) === 1) titles.set(at, title);
  }
  return titles;
}

/**
 * Where you left off, newest first, at most `limit`: one row per folder and
 * harness (the newest session wins, so one folder cannot fill the list), and
 * each conversation by its last message. A session shows its folder's name
 * and its title where the Brain-connected list has one; never its id.
 */
export function homeBasePlaces({
  conversations,
  limit = 10,
  sessions,
  titles,
}: {
  conversations: readonly HomeBaseConversation[];
  limit?: number;
  sessions: Partial<Record<HarnessRuntimeFamily, readonly HarnessSession[]>>;
  titles: Partial<
    Record<HarnessRuntimeFamily, readonly ConnectedRuntimeSession[]>
  >;
}): HomeBasePlace[] {
  const places: HomeBasePlace[] = [];
  for (const runtime of ["claude_code", "codex"] as const) {
    const listed = sessions[runtime] ?? [];
    const titled = titlesBySecond(listed, titles[runtime] ?? []);
    const newest = new Map<string, HomeBasePlace>();
    for (const session of listed) {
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
        title: titled.get(second(at)) ?? null,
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
