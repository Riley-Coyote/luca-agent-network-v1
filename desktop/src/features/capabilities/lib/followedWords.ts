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
  /** Where answering means going (" in Claude Code"), said only on a
   *  needs-you tag, else "": drawn at the regular weight in the names' grey
   *  after the ask. */
  where: string;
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
      | "where"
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
    where: extra.where ?? "",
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
  const where = app ? ` in ${app}` : "";
  return words("needs_you", `${said}${where}`, "asks", {
    needsYouKind: known,
    short: "Needs you",
    shortTag: said,
    where,
  });
}

/**
 * An own task's words in a room's stack, where the ask it waits on is drawn
 * above it: the ask is the signal, so the work row never repeats its mark
 * (WP-80b round 2). "Waiting for your OK" or "Waiting for your answer", in
 * the calm ink, with no dot; its place in the order does not change. Other
 * words, and every other place (the rail keeps its own), are untouched.
 */
export function ownWordsUnderAsk(
  said: FollowedWords | null,
  kind: NeedsYouKind | null,
): FollowedWords | null {
  if (said?.stage !== "needs_you") return said;
  if (kind !== "permission" && kind !== "question") return said;
  return words(
    "needs_you",
    kind === "permission" ? "Waiting for your OK" : "Waiting for your answer",
    "calm",
    { needsYouKind: kind, short: said.short },
  );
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

/** The session's app hit an error. "In {app}" is said only where the person
 *  must go to answer (needs-you). */
function errorWords(endedAt: number | null): FollowedWords {
  return words("failed", "Hit an error", "failed", { short: "Error", endedAt });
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
      // The session stopped in its own app: said where, as an ask is
      // (WP-80b round 2), so it never reads as a stop made here.
      return words("interrupted", `Stopped in ${app}`, "unsure", {
        short: "Stopped",
        shortTag: "Stopped",
        where: ` in ${app}`,
        endedAt: endedAtOf(progress.at),
      });
    case "failed":
      return errorWords(endedAtOf(progress.at));
    case "not_delivered":
      return words("not_delivered", "Not delivered", "failed", {
        short: "Not sent",
        endedAt: endedAtOf(progress.at),
      });
  }
}

/** What a follow that stopped short of an ending adds after the last tag:
 *  a day with no news, or a session file that shrank or was replaced. */
const FOLLOW_ENDED_WORDS: Readonly<Record<string, string>> = {
  stopped_after_a_day: "no news for a day",
  // Followed for a while, then lost: not the calm "can't follow it" of a
  // session that could never be followed (WP-80b round 2).
  lost_track: "lost track of it",
};

/** An ending: once said, the follow has nothing more to wait for. */
export function isEnding(stage: FollowedStage): boolean {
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
      tag: "Delivered · can't follow it",
    });
  const after = FOLLOW_ENDED_WORDS[task.nativeFollowEnded ?? ""];
  if (after && !isEnding(base.stage))
    return {
      ...base,
      tag: `${base.tag} · ${after}`,
      word: `${base.word} · ${after}`,
      short: "No news",
      shortTag: `${base.shortTag} · ${after}`,
      tone: "unsure",
      alive: false,
    };
  return base;
}

/** A followed message whose session ended (Finished, Stopped, Hit an
 *  error, Not delivered): its words, else null. */
export function followedEnding(task: FollowedTask): FollowedWords | null {
  const words = followedMessageWords(task);
  return words && isEnding(words.stage) ? words : null;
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
      // A stop the person made here is at rest, not a ring (WP-80b).
      return words("stopped", "Stopped", "calm", { endedAt: ended });
    case "interrupted":
      return words("interrupted", "Stopped when the app closed", "unsure", {
        short: "Stopped",
        endedAt: ended,
      });
    case "failed":
      return errorWords(ended);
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
  if (
    words.alive ||
    words.tone === "asks" ||
    UNDER_WAY.has(words.stage) ||
    wantsALook(words)
  )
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

/**
 * What wants a look: every tag with a ring or a filled dot (WP-80b, Decided
 * 7). An ending nobody here chose or can vouch for: an error, a message not
 * delivered or not known to have arrived, a followed session that stopped,
 * no news for a day, can't follow it, a run cut off when the app closed. One
 * definition, read by the stack's order, the rail (which keeps such a row,
 * with its word, until it is dismissed or its day is over) and the notices.
 */
export function wantsALook(words: Pick<FollowedWords, "tone">): boolean {
  return words.tone === "failed" || words.tone === "unsure";
}

/** The order a stack sorts its rows in, lower first: what needs the person,
 *  what wants a look, what is working, what is on its way (Sending…,
 *  Delivered, Picked up), then the rest. */
export function followedRank(
  words: Pick<FollowedWords, "alive" | "stage" | "tone">,
) {
  if (words.tone === "asks") return 0;
  if (wantsALook(words)) return 1;
  if (words.alive) return 2;
  if (UNDER_WAY.has(words.stage)) return 3;
  return 4;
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
