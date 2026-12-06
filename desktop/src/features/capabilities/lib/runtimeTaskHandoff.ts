import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import {
  type FollowedStage,
  type FollowedTone,
  type FollowedWords,
  followedMessageWords,
  followedRank,
} from "./followedWords";
import { taskNoticeRevision } from "./runtimeTaskNotices";
import { runtimeTaskNativeHandoff } from "./runtimeTaskPresentation";

/**
 * Where a message Luca handed to another app stands, and how loud it says
 * so: the one mapping's own names (`followedWords.ts`). A row never words a
 * state itself.
 */
export type HandoffStage = FollowedStage;
export type HandoffTone = FollowedTone;

/** How a row behaves at each place: whether the owner may close it, whether
 *  the next message clears it, whether it is a problem the app's other
 *  places also show. Words and tone come from `followedMessageWords`. */
function rowBehaviour(
  words: FollowedWords,
  task: Pick<RuntimeTaskProjection, "nativeProgress" | "nativeFollowEnded">,
): { dismissable: boolean; leavesOnNextMessage: boolean; problem: boolean } {
  // Delivered with nothing more to follow: current only until the next
  // message, as before the app could follow it.
  const settledDelivery =
    words.stage === "delivered" &&
    (!task.nativeFollowEnded ||
      task.nativeFollowEnded === "could_never_be_followed");
  // The send itself went wrong (no step proven): the same notice the rail
  // and Needs you acknowledge.
  const sendProblem =
    !task.nativeProgress &&
    (words.stage === "not_confirmed" || words.stage === "not_delivered");
  return {
    // Work going on, or waiting on the person, is current: it is not closed
    // by hand. Everything else, an ending included, stays until dismissed.
    dismissable:
      words.stage !== "sending" && words.tone !== "asks" && !words.alive,
    leavesOnNextMessage: settledDelivery,
    problem: sendProblem,
  };
}

/** The label the app makes up when it knows no session name. */
const MADE_UP_SESSION_LABEL = /^(?:claude code|codex) session [0-9a-f]{8}$/i;

export type HandoffRow = {
  taskId: string;
  stage: HandoffStage;
  /** The whole tag the row says ("Finished · 2:14 pm"). */
  word: string;
  tone: HandoffTone;
  /** Work going on now: the tag's small mark moves. */
  alive: boolean;
  /** "Claude Code" or "Codex". */
  app: string;
  /** "Claude Code · {the session's name}", or the app's name alone: what a
   *  screen reader hears and the buttons' names are made of. */
  label: string;
  /** What the row shows: the session's name alone (the mark already names
   *  the app), or the app's name when the session has none. */
  shown: string;
  /** What was asked: the task's summary. */
  summary: string;
  runtimeFamily: RuntimeTaskProjection["runtimeFamily"];
  canOpen: boolean;
  canRetry: boolean;
  dismissable: boolean;
  problem: boolean;
  leavesOnNextMessage: boolean;
  /** When the app last changed this hand-off, in milliseconds. */
  changedAt: number;
  /** The mapping's words, for the shared tag. */
  words: FollowedWords;
};

/** A message handed to another app's session, as opposed to Polyphonic's own
 *  run (a new task or a saved session continued keeps its own row). */
export function isRuntimeTaskHandoff(
  task: Pick<RuntimeTaskProjection, "state" | "controlOwner">,
): boolean {
  return runtimeTaskNativeHandoff(task);
}

/** The session's name as the task gives it, or null when all there is is the
 *  app's own made-up label. */
export function handoffSessionName(
  targetLabel: string | null | undefined,
): string | null {
  const name = targetLabel?.trim() ?? "";
  if (!name || MADE_UP_SESSION_LABEL.test(name)) return null;
  if (/^(?:claude code|codex)$/i.test(name)) return null;
  return name;
}

/**
 * What a person reads for a session a message goes to: its real name, else
 * its folder's name, never the app's made-up label. Null when neither is
 * known.
 */
export function sessionShownName(
  targetLabel: string | null | undefined,
  workingFolder: string | null | undefined,
): string | null {
  const name = handoffSessionName(targetLabel);
  if (name) return cleanShownName(name);
  return cleanShownName(
    workingFolder?.split(/[\\/]/).filter(Boolean).at(-1) ?? "",
  );
}

/** Characters a person can't see but a model reads, or that reorder the
 *  words around them: native's list exactly (session_names.rs
 *  `is_hidden_format`: Default_Ignorable less U+200C, U+200D, U+FE0E and
 *  U+FE0F, plus U+FFF9..FFFB). The joiners stay, so an emoji keeps its shape. */
function isHiddenFormat(code: number) {
  return (
    code === 0xad ||
    code === 0x34f ||
    code === 0x61c ||
    (code >= 0x115f && code <= 0x1160) ||
    (code >= 0x17b4 && code <= 0x17b5) ||
    (code >= 0x180b && code <= 0x180f) ||
    code === 0x200b ||
    (code >= 0x200e && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0d) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff0 && code <= 0xfffb) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a) ||
    (code >= 0xe0000 && code <= 0xe0fff)
  );
}

/** Letters that draw nothing (session_names.rs `is_blank_letter`). */
function isBlankLetter(code: number) {
  return (
    code === 0x3164 ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0xffa0 ||
    code === 0x2800
  );
}

/** A control character (Unicode Cc), as Rust's `char::is_control`. */
function isControl(code: number) {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** Double quotation marks of any kind, each shown as its single
 *  counterpart (WP-89): the shown name sits inside curly double quotes, so
 *  a name's own can never close them and go on in the app's voice. Display
 *  only; the session keeps its own title. */
const SINGLE_FOR_DOUBLE = new Map<number, string>([
  [0x22, "'"],
  [0xff02, "'"],
  [0x201c, String.fromCodePoint(0x2018)],
  [0x201d, String.fromCodePoint(0x2019)],
  [0x201e, String.fromCodePoint(0x201a)],
  [0x201f, String.fromCodePoint(0x201b)],
  [0xab, String.fromCodePoint(0x2039)],
  [0xbb, String.fromCodePoint(0x203a)],
  [0x2033, String.fromCodePoint(0x2032)],
  [0x2036, String.fromCodePoint(0x2035)],
  // Look-alikes that pass for a double quote at body size (wp79-check).
  [0x275d, String.fromCodePoint(0x275b)],
  [0x275e, String.fromCodePoint(0x275c)],
  [0x1f676, String.fromCodePoint(0x275b)],
  [0x1f677, String.fromCodePoint(0x275c)],
  [0x1f678, String.fromCodePoint(0x275f)],
  [0x301d, String.fromCodePoint(0x2018)],
  [0x301e, String.fromCodePoint(0x2019)],
  [0x301f, String.fromCodePoint(0x201a)],
  [0x2ba, String.fromCodePoint(0x2b9)],
  [0x2dd, String.fromCodePoint(0xb4)],
  [0x5f4, String.fromCodePoint(0x5f3)],
  [0x3003, "'"],
]);

const MAX_NAME_CHARS = 80;

/** A name as native cleans a title (session_names.rs `clean_name`): one
 *  line, control and hidden characters out, at most 80 characters. A folder's
 *  name never passed through native's cleaning, so it is cleaned here. */
function cleanShownName(raw: string): string | null {
  const line = [...raw]
    .map((char) => (/\s/u.test(char) ? " " : char))
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return !isControl(code) && !isHiddenFormat(code);
    })
    .map((char) => SINGLE_FOR_DOUBLE.get(char.codePointAt(0) ?? 0) ?? char)
    .join("")
    .split(" ")
    .filter(Boolean)
    .join(" ");
  const chars = [...line];
  if (
    chars.every(
      (char) => char === " " || isBlankLetter(char.codePointAt(0) ?? 0),
    )
  )
    return null;
  if (chars.length <= MAX_NAME_CHARS) return line;
  return `${chars
    .slice(0, MAX_NAME_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * The name a hand-off is drawn under, in every place: never the bare app
 * name beside the app's own mark. Its session's real name, else its
 * folder's, else what the message was about.
 */
export function handoffShownName(
  task: Pick<
    RuntimeTaskProjection,
    "targetLabel" | "workingFolder" | "summary"
  >,
): string | null {
  return (
    sessionShownName(task.targetLabel, task.workingFolder) ??
    (task.summary.trim() || null)
  );
}

/** The row a hand-off draws, or null when it draws none. */
export function handoffRow(
  task: RuntimeTaskProjection,
  now = new Date(),
): HandoffRow | null {
  if (!isRuntimeTaskHandoff(task)) return null;
  const words = followedMessageWords(task, now);
  if (!words) return null;
  const behaviour = rowBehaviour(words, task);
  const app = task.runtimeFamily === "codex" ? "Codex" : "Claude Code";
  const name = handoffShownName(task);
  const progressAt = task.nativeProgress?.at ?? Number.NaN;
  return {
    taskId: task.taskId,
    stage: words.stage,
    word: words.tag,
    tone: words.tone,
    alive: words.alive,
    app,
    label: name ? `${app} · ${name}` : app,
    shown: name ?? app,
    summary: task.summary.trim(),
    runtimeFamily: task.runtimeFamily,
    // The app can open only a Codex chat it sent to
    // (open_runtime_task_native_session, codex://threads/<id>). Claude Code
    // has no proven way to bring a session to the front: no button.
    canOpen:
      task.runtimeFamily === "codex" &&
      task.controlOwner === "native_app" &&
      task.operation === "send_message" &&
      Boolean(task.providerSessionId?.trim()),
    canRetry: words.stage === "not_delivered" && task.canRetry,
    dismissable: behaviour.dismissable,
    problem: behaviour.problem,
    leavesOnNextMessage: behaviour.leavesOnNextMessage,
    changedAt: Math.max(
      Date.parse(task.updatedAt) || 0,
      Number.isFinite(progressAt) ? progressAt : 0,
    ),
    words,
  };
}

/** What a dismissal remembers of a hand-off: its state and failure, hashed so
 *  no diagnostic text is kept (the notices' own revision). */
export function handoffRevision(task: RuntimeTaskProjection): string {
  // The proven step joins it, so a row dismissed at one step comes back when
  // the session starts wanting the person.
  const step = task.nativeProgress
    ? `${task.nativeProgress.step}:${task.nativeProgress.needsYouKind ?? ""}`
    : "";
  return step
    ? `${taskNoticeRevision(task)}|${step}`
    : taskNoticeRevision(task);
}

/**
 * Whether a dismissal still covers the hand-off. It covers the hand-off only
 * in the state it was dismissed in: a later change to a state that wants a
 * glance (Not sure it arrived, Not delivered, a different failure, or the
 * session needing the person) brings the row back, once; a change to a calm
 * state does not.
 */
export function handoffStillDismissed(
  row: Pick<HandoffRow, "problem" | "tone">,
  dismissedRevision: string | null | undefined,
  currentRevision: string,
): boolean {
  if (!dismissedRevision) return false;
  return (
    dismissedRevision === currentRevision ||
    (!row.problem && row.tone !== "asks")
  );
}

/** Whether the owner has written in the conversation since the hand-off was
 *  delivered. Message times are whole seconds; the delivery's second counts. */
export function ownerWroteSince(
  task: Pick<RuntimeTaskProjection, "updatedAt">,
  latestOwnerMessageSeconds: number | null,
): boolean {
  if (latestOwnerMessageSeconds === null) return false;
  const deliveredAt = Date.parse(task.updatedAt);
  if (!Number.isFinite(deliveredAt)) return false;
  return latestOwnerMessageSeconds >= Math.floor(deliveredAt / 1_000);
}

/**
 * The rows the conversation shows: what wants the person first, then what is
 * working, then the rest, each group oldest first (WP-80, Decided 2).
 * `currentProblem` says whether a failed hand-off is still an open issue
 * (the same acknowledgement the app's other places read).
 */
export function visibleHandoffRows(
  tasks: readonly RuntimeTaskProjection[],
  options: {
    dismissed: ReadonlySet<string>;
    /** The revision each hand-off was dismissed at, if it was. */
    dismissedRevision?: (task: RuntimeTaskProjection) => string | null;
    latestOwnerMessageSeconds: number | null;
    currentProblem: (task: RuntimeTaskProjection) => boolean;
  },
): HandoffRow[] {
  return tasks
    .filter((task) => !options.dismissed.has(task.taskId))
    .flatMap((task) => {
      const row = handoffRow(task);
      if (!row) return [];
      if (
        handoffStillDismissed(
          row,
          options.dismissedRevision?.(task),
          handoffRevision(task),
        )
      )
        return [];
      if (
        row.leavesOnNextMessage &&
        ownerWroteSince(task, options.latestOwnerMessageSeconds)
      )
        return [];
      if (row.problem && !options.currentProblem(task)) return [];
      return [{ row, startedAt: task.startedAt }];
    })
    .sort(
      (left, right) =>
        followedRank(left.row) - followedRank(right.row) ||
        left.startedAt.localeCompare(right.startedAt),
    )
    .map(({ row }) => row);
}

/**
 * What a screen reader hears: a row that appears or changes its word because
 * the app changed it while the conversation was open. The hand-offs already
 * there when it opened are never read out, however late they arrive.
 */
export function handoffAnnouncement(
  previous: ReadonlyMap<string, string>,
  rows: readonly HandoffRow[],
  openedAt: number,
): string {
  return rows
    .filter(
      (row) =>
        previous.get(row.taskId) !== row.word && row.changedAt >= openedAt,
    )
    .map((row) => `${row.label}: ${row.word}`)
    .join(". ");
}

/** What was asked, when it says more than the row's name already does. */
function askedOf(row: Pick<HandoffRow, "shown" | "summary">): string | null {
  const asked = row.summary.trim();
  return asked && asked !== row.shown ? asked : null;
}

/**
 * A row's tooltip: what the row can't show, the full label and what was
 * asked. Its state stays out: the row shows it, and under a resting pointer
 * it would go stale.
 */
export function handoffTooltip(
  row: Pick<HandoffRow, "label" | "shown" | "summary">,
): string {
  return [row.label, askedOf(row)].filter(Boolean).join(", ");
}

/**
 * Each row's name for its buttons, unique among the rows showing: the label
 * (with the session's name when there is one), what was asked, and its
 * state, always; where two are still equal, a count in the order they show.
 */
export function handoffAccessibleNames(
  rows: readonly HandoffRow[],
): Map<string, string> {
  const full = rows.map((row) =>
    [row.label, askedOf(row), row.word].filter(Boolean).join(", "),
  );
  const counts = new Map<string, number>();
  for (const name of full) counts.set(name, (counts.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  const names = new Map<string, string>();
  rows.forEach((row, index) => {
    const name = full[index] ?? row.label;
    if ((counts.get(name) ?? 0) < 2) {
      names.set(row.taskId, name);
      return;
    }
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    names.set(row.taskId, `${name}, ${count}`);
  });
  return names;
}

/**
 * The rows that show what was asked after their name: only where two rows
 * showing share a name, so the person can tell them apart. Read from the
 * rows actually shown: when one leaves, the other drops its piece.
 */
export function handoffRowsSharingName(
  rows: readonly Pick<HandoffRow, "taskId" | "shown" | "summary">[],
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(row.shown, (counts.get(row.shown) ?? 0) + 1);
  return new Set(
    rows
      .filter((row) => (counts.get(row.shown) ?? 0) > 1 && askedOf(row))
      .map((row) => row.taskId),
  );
}
