import type {
  RuntimeTaskProjection,
  RuntimeTaskState,
} from "@/shared/api/tauriRuntimeTasks";
import { harnessTimeLabel } from "@/features/harness-dashboard/model";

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
  /** The whole tag: "Finished · 2:14 PM", "Needs your OK". */
  tag: string;
  /** The tag without its time, for a place that already says when. */
  word: string;
  tone: FollowedTone;
  /** Work going on right now: its small mark moves (it rests under reduced
   *  motion). */
  alive: boolean;
  /** Set only on `needs_you`. */
  needsYouKind: NeedsYouKind | null;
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
  extra: Partial<Pick<FollowedWords, "alive" | "needsYouKind" | "tag">> = {},
): FollowedWords {
  return {
    stage,
    word,
    tag: extra.tag ?? word,
    tone,
    alive: extra.alive ?? false,
    needsYouKind: extra.needsYouKind ?? null,
  };
}

/** A session waiting on the person, by what it waits on. */
export function needsYouWords(kind: NeedsYouKind | null | undefined) {
  const known: NeedsYouKind = kind ?? "other";
  return words("needs_you", NEEDS_YOU_TAGS[known], "asks", {
    needsYouKind: known,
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
  });
}

/** Before any step is proven, the send itself: what the app reports. */
const DELIVERY_BY_STATE: Partial<
  Record<RuntimeTaskState, () => FollowedWords>
> = {
  queued: () => words("sending", "Sending…", "calm"),
  awaiting_native: () => words("delivered", "Delivered", "calm"),
  interrupted: () => words("not_confirmed", "Not sure it arrived", "unsure"),
  failed: () => words("not_delivered", "Not delivered", "failed"),
};

type FollowedTask = Pick<
  RuntimeTaskProjection,
  "state" | "runtimeFamily" | "nativeProgress" | "nativeFollowEnded"
>;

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
      return needsYouWords(progress.needsYouKind);
    case "finished":
      return finishedWords(progress.at, now);
    case "interrupted":
      return words("interrupted", `Stopped in ${app}`, "unsure");
    case "failed":
      return words("failed", `Hit an error in ${app}`, "failed");
    case "not_delivered":
      return words("not_delivered", "Not delivered", "failed");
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
  if (!step && task.nativeFollowEnded === "could_never_be_followed")
    return words("delivered", "Delivered", "calm", {
      tag: "Delivered · can't follow it from here",
    });
  if (task.nativeFollowEnded === "stopped_after_a_day" && !isEnding(base.stage))
    return {
      ...base,
      tag: `${base.tag} · no news for a day`,
      word: `${base.word} · no news for a day`,
      tone: "unsure",
      alive: false,
    };
  return base;
}

/** A message handed to another app's session, as opposed to Polyphonic's own
 *  run. The same test the rest of the app uses (`runtimeTaskNativeHandoff`). */
export function isFollowedMessage(
  task: Pick<RuntimeTaskProjection, "state" | "controlOwner">,
): boolean {
  return task.controlOwner === "native_app" || task.state === "awaiting_native";
}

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
      return words("stopped", "Stopped", "unsure");
    case "interrupted":
      return words("interrupted", "Stopped when the app closed", "unsure");
    case "failed":
      return words("failed", `Hit an error in ${app}`, "failed");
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
