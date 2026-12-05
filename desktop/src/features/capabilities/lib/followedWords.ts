import type {
  RuntimeTaskProjection,
  RuntimeTaskState,
} from "@/shared/api/tauriRuntimeTasks";
import { runtimeTaskNativeHandoff } from "@/features/capabilities/lib/runtimeTaskPresentation";
import { harnessTimeLabel } from "@/shared/lib/rowTimeLabel";

/**
 * The words for where a session's work stands (WP-80): one mapping, read by
 * every place that says it (Luca's conversation, Home, the rail under an
 * app, the app page's list and its foot line, the classic card). What is
 * proven goes in; a short tag and its tone come out. No other copy of these
 * words exists. Pure, so it is unit-tested under node.
 */

/**
 * How loud a tag is. `calm` is a quiet word; `asks` is the one thing that
 * wants the person (ink, the signal dot); `done` is an ending said once,
 * quietly; `unsure` and `failed` each carry their own mark. Never colour
 * alone.
 */
export type FollowedTone = "calm" | "asks" | "done" | "unsure" | "failed";

/** What a waiting session waits on. */
export type NeedsYouKind = "permission" | "question" | "other";

/** Where the work stands, as one name per proven place. */
export type FollowedStage =
  | "starting"
  | "sending"
  | "delivered"
  | "not_confirmed"
  | "not_delivered"
  | "picked_up"
  | "working"
  | "needs_you"
  | "finished"
  | "stopped"
  | "interrupted"
  | "failed";

export type FollowedWords = {
  stage: FollowedStage;
  /** The whole tag, for a place away from the session's own app (Luca's
   *  conversation, the classic card): "Finished · 2:14 PM", and, for a
   *  session in its own app, where answering it means going: "Needs your OK
   *  in Claude Code". */
  tag: string;
  /** The tag without its time, for a place that already says when. */
  word: string;
  tone: FollowedTone;
  /** Work going on right now: its small mark moves (it rests under reduced
   *  motion). */
  alive: boolean;
  /** Set only on `needs_you`. */
  needsYouKind: NeedsYouKind | null;
  /** The one short word, nine characters or fewer, for a narrow place under
   *  the app's own name (the rail's rows, the app page's list): no time, no
   *  "in {app}", and every needs-you kind as "Needs you" (the page says
   *  which). */
  short: string;
  /** The tag without "in {app}", for a line under the app's name about work
   *  Polyphonic runs there ("Finished · 2:14 pm", "Needs your OK", "Hit an
   *  error"). */
  shortTag: string;
  /** The ending's time as the tag says it ("2:14 pm"), else "": drawn in the
   *  quieter ink after its word. */
  time: string;
  /** When an ending happened (ms), else null. */
  endedAt: number | null;
};

/** The three ways a session says it wants the person. */
export const NEEDS_YOU_TAGS: Readonly<Record<NeedsYouKind, string>> = {
  question: "Has a question",
  permission: "Needs your OK",
  other: "Needs you",
};

/** The app's name for a runtime family. */
export function followedAppName(
  runtimeFamily: RuntimeTaskProjection["runtimeFamily"],
): string {
  return runtimeFamily === "codex" ? "Codex" : "Claude Code";
}

/**
 * When something finished, as the tag says it: the app page's own row time
 * ("2:14 pm", "Yesterday", "Monday", "Dec 3"). Empty when not known.
 */
export function followedTimeLabel(at: number, now = new Date()): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  return harnessTimeLabel(new Date(at).toISOString(), now);
}

function words(
  stage: FollowedStage,
  word: string,
  tone: FollowedTone,
  extra: Partial<
    Pick<
      FollowedWords,
      | "alive"
      | "endedAt"
      | "needsYouKind"
      | "short"
      | "shortTag"
      | "tag"
      | "time"
    >
  > = {},
): FollowedWords {
  return {
    stage,
    word,
    tag: extra.tag ?? word,
    tone,
    alive: extra.alive ?? false,
    needsYouKind: extra.needsYouKind ?? null,
    short: extra.short ?? word,
    shortTag: extra.shortTag ?? extra.tag ?? word,
    time: extra.time ?? "",
    endedAt: extra.endedAt ?? null,
  };
}

/** An ending's time (ms), or null when it is not known. */
const endedAtOf = (at: number) => (Number.isFinite(at) && at > 0 ? at : null);

/**
 * A session waiting on the person, by what it waits on. `app` is where
 * answering it means going (a session in its own app): the whole tag says
 * so. Work Polyphonic runs has its card right there, and passes none.
 */
export function needsYouWords(
  kind: NeedsYouKind | null | undefined,
  app: string | null = null,
) {
  const known: NeedsYouKind = kind ?? "other";
  const said = NEEDS_YOU_TAGS[known];
  return words("needs_you", app ? `${said} in ${app}` : said, "asks", {
    needsYouKind: known,
    short: "Needs you",
    shortTag: said,
  });
}

/** A session at work. */
export function workingWords(): FollowedWords {
  return words("working", "Working", "calm", { alive: true });
}

/** An ending, with its time when known. */
export function finishedWords(at: number, now = new Date()): FollowedWords {
  const time = followedTimeLabel(at, now);
  return words("finished", "Finished", "done", {
    tag: time ? `Finished · ${time}` : "Finished",
    time,
    endedAt: endedAtOf(at),
  });
}

/** Before any step is proven, the send itself: what the app reports. */
const DELIVERY_BY_STATE: Partial<
  Record<RuntimeTaskState, () => FollowedWords>
> = {
  queued: () => words("sending", "Sending…", "calm"),
  awaiting_native: () => words("delivered", "Delivered", "calm"),
  interrupted: () =>
    words("not_confirmed", "Not sure it arrived", "unsure", {
      short: "Not sure",
    }),
  failed: () =>
    words("not_delivered", "Not delivered", "failed", { short: "Not sent" }),
};

type FollowedTask = Pick<
  RuntimeTaskProjection,
  "state" | "runtimeFamily" | "nativeProgress" | "nativeFollowEnded"
>;

/** The session's app hit an error. */
function errorWords(app: string, endedAt: number | null): FollowedWords {
  return words("failed", `Hit an error in ${app}`, "failed", {
    short: "Error",
    shortTag: "Hit an error",
    endedAt,
  });
}

/** The step a session's own app proved, in words. */
function stepWords(task: FollowedTask, now: Date): FollowedWords | null {
  const progress = task.nativeProgress;
  if (!progress) return null;
  const app = followedAppName(task.runtimeFamily);
  switch (progress.step) {
    case "picked_up":
      return words("picked_up", "Picked up", "calm");
    case "working":
      return workingWords();
    case "needs_you":
      return needsYouWords(progress.needsYouKind, app);
    case "finished":
      return finishedWords(progress.at, now);
    case "interrupted":
      return words("interrupted", `Stopped in ${app}`, "unsure", {
        short: "Stopped",
        shortTag: "Stopped",
        endedAt: endedAtOf(progress.at),
      });
    case "failed":
      return errorWords(app, endedAtOf(progress.at));
    case "not_delivered":
      return words("not_delivered", "Not delivered", "failed", {
        short: "Not sent",
        endedAt: endedAtOf(progress.at),
      });
  }
}

/** An ending: once said, the follow has nothing more to wait for. */
function isEnding(stage: FollowedStage): boolean {
  return (
    stage === "finished" ||
    stage === "failed" ||
    stage === "interrupted" ||
    stage === "not_delivered"
  );
}

/**
 * A message Luca sent into another app's session, in words. A proven step
 * beats the send's own state; a follow that ended changes the last tag.
 * Null for a task the app does not follow this way.
 */
export function followedMessageWords(
  task: FollowedTask,
  now = new Date(),
): FollowedWords | null {
  const step = stepWords(task, now);
  const base = step ?? DELIVERY_BY_STATE[task.state]?.() ?? null;
  if (!base) return null;
  // Only a send proven delivered is re-worded: an unsure or failed send
  // keeps its own words whatever the follower says after.
  if (
    !step &&
    base.stage === "delivered" &&
    task.nativeFollowEnded === "could_never_be_followed"
  )
    return words("delivered", "Delivered", "calm", {
      tag: "Delivered · can't follow it from here",
    });
  if (task.nativeFollowEnded === "stopped_after_a_day" && !isEnding(base.stage))
    return {
      ...base,
      tag: `${base.tag} · no news for a day`,
      word: `${base.word} · no news for a day`,
      short: "No news",
      shortTag: `${base.shortTag} · no news for a day`,
      tone: "unsure",
      alive: false,
    };
  return base;
}

/** A followed message's stages while it is still under way. */
const FOLLOWED_UNDER_WAY: ReadonlySet<FollowedStage> = new Set([
  "sending",
  "delivered",
  "picked_up",
  "working",
  "needs_you",
]);

/**
 * A followed message still under way: from the moment it is sent until it
 * ends or stops being followed (Sending…, Delivered, Picked up, Working,
 * Needs you). The rail keeps it under its app for exactly that long.
 */
export function followedUnderWay(task: FollowedTask): boolean {
  if (task.nativeFollowEnded) return false;
  const words = followedMessageWords(task);
  return Boolean(words && FOLLOWED_UNDER_WAY.has(words.stage));
}

/** A message handed to another app's session, as opposed to Polyphonic's own
 *  run: the one test the rest of the app uses, under this file's name. */
export const isFollowedMessage = runtimeTaskNativeHandoff;

/**
 * Any runtime task in words, wherever it shows. A followed message reads
 * `followedMessageWords`; a task Polyphonic runs reads its own state, and
 * `needsYou` (what an open request in its conversation waits on) makes a
 * running task say so instead of Working.
 */
export function runtimeTaskWords(
  task: FollowedTask &
    Pick<RuntimeTaskProjection, "controlOwner" | "completedAt" | "updatedAt">,
  options: { needsYou?: NeedsYouKind | null; now?: Date } = {},
): FollowedWords | null {
  const now = options.now ?? new Date();
  if (isFollowedMessage(task)) return followedMessageWords(task, now);
  const app = followedAppName(task.runtimeFamily);
  const ended = endedAtOf(Date.parse(task.completedAt ?? task.updatedAt));
  switch (task.state) {
    case "queued":
      // Not running yet: a message is "sending", a run is "starting".
      return options.needsYou
        ? needsYouWords(options.needsYou)
        : words("starting", "Starting…", "calm", { alive: true });
    case "active":
      return options.needsYou
        ? needsYouWords(options.needsYou)
        : workingWords();
    case "stopping":
      return words("working", "Stopping", "calm", { alive: true });
    case "succeeded":
      return finishedWords(Date.parse(task.completedAt ?? task.updatedAt), now);
    case "stopped":
      return words("stopped", "Stopped", "unsure", { endedAt: ended });
    case "interrupted":
      return words("interrupted", "Stopped when the app closed", "unsure", {
        short: "Stopped",
        endedAt: ended,
      });
    case "failed":
      return errorWords(app, ended);
    case "awaiting_native":
      return null;
  }
}

/**
 * What an open session in another app is doing, as the app page's list says
 * it: Working, or one of the three needs-you tags. Idle, or not known, says
 * nothing.
 */
export function sessionActivityWords(
  activity: "working" | "needs_you" | "idle" | null | undefined,
  needsYouKind: NeedsYouKind | null | undefined,
): FollowedWords | null {
  if (activity === "working") return workingWords();
  if (activity === "needs_you") return needsYouWords(needsYouKind);
  return null;
}

/** A message on its way that has not ended: its word is live news. */
const UNDER_WAY: ReadonlySet<FollowedStage> = new Set([
  "sending",
  "delivered",
  "picked_up",
]);

/**
 * Whether a row that rests on its time (the rail's rows under an app) says
 * its word instead: a live state always does (Starting…, Sending…,
 * Delivered, Picked up, Working, a needs-you tag); an ending only on the day
 * it happened; anything else rests on its time.
 */
export function saysWordAtRest(
  words: Pick<FollowedWords, "alive" | "endedAt" | "stage" | "tone">,
  now = new Date(),
): boolean {
  if (words.alive || words.tone === "asks" || UNDER_WAY.has(words.stage))
    return true;
  if (words.endedAt === null) return false;
  const day = new Date(words.endedAt);
  return (
    day.getFullYear() === now.getFullYear() &&
    day.getMonth() === now.getMonth() &&
    day.getDate() === now.getDate()
  );
}

/** How many things need the person, as one line says it: "1 needs you",
 *  "3 need you". The one place that sentence is built. */
export function needsYouCount(count: number): string {
  return count === 1 ? "1 needs you" : `${count} need you`;
}

/** The order a stack sorts its rows in: what wants the person, then what is
 *  working, then the rest. Lower first. */
export function followedRank(words: Pick<FollowedWords, "tone" | "alive">) {
  if (words.tone === "asks") return 0;
  if (words.alive) return 1;
  return 2;
}

/**
 * What an open request in a task's own conversation waits on, from the
 * app's open cards (`waitingOnYouStore`): an OK first, then a question. Null
 * when nothing there waits on the person. Only a task Polyphonic runs is
 * asked this way; a followed message's session says it itself.
 */
export function taskNeedsYou(
  task: Pick<RuntimeTaskProjection, "conversationId" | "residentPubkey">,
  cards: readonly {
    kind: string;
    conversationId: string;
    residentPubkey: string;
  }[],
): NeedsYouKind | null {
  const resident = task.residentPubkey.toLowerCase();
  const mine = cards.filter(
    (card) =>
      card.conversationId === task.conversationId &&
      card.residentPubkey.toLowerCase() === resident,
  );
  if (mine.some((card) => card.kind === "permission")) return "permission";
  if (mine.some((card) => card.kind === "question")) return "question";
  return mine.length > 0 ? "other" : null;
}
