import type {
  RuntimeTaskProjection,
  RuntimeTaskState,
} from "@/shared/api/tauriRuntimeTasks";
import { taskNoticeRevision } from "./runtimeTaskNotices";
import { runtimeTaskNativeHandoff } from "./runtimeTaskPresentation";

/**
 * Where a message Luca handed to another app stands. The first four are what
 * the app reports today. The last four are named places for what a later
 * report can say; nothing produces them until the app does.
 */
export type HandoffStage =
  | "sending"
  | "delivered"
  | "not_confirmed"
  | "not_delivered"
  | "picked_up"
  | "working"
  | "finished"
  | "needs_you";

/**
 * How a row's word stands beside its name. `calm` is a quiet tag after the
 * name; `unsure` and `failed` rise above it, each with its own mark, so a
 * problem never reads as a success and never by colour alone. Keyed by tone,
 * not by stage, so a later stage takes the look of the tone it has.
 */
export type HandoffTone = "calm" | "unsure" | "failed";

type HandoffStageRow = {
  /** The one word the row says at its right. */
  word: string;
  /** How loud the word is (`HandoffTone`). */
  tone: HandoffTone;
  /** Delivered work is not current for long: the next message clears it. */
  leavesOnNextMessage: boolean;
  /** The owner may close the row themselves. */
  dismissable: boolean;
  /** Something went wrong; it stays until the owner dismisses it. */
  problem: boolean;
};

/** One table: each stage's row. `null` is a place the app cannot reach yet. */
export const HANDOFF_STAGE_ROWS: Readonly<
  Record<HandoffStage, HandoffStageRow | null>
> = {
  sending: {
    word: "Sending…",
    tone: "calm",
    leavesOnNextMessage: false,
    dismissable: false,
    problem: false,
  },
  delivered: {
    word: "Delivered",
    tone: "calm",
    leavesOnNextMessage: true,
    dismissable: true,
    problem: false,
  },
  not_confirmed: {
    word: "Not sure it arrived",
    tone: "unsure",
    leavesOnNextMessage: false,
    dismissable: true,
    problem: true,
  },
  not_delivered: {
    word: "Not delivered",
    tone: "failed",
    leavesOnNextMessage: false,
    dismissable: true,
    problem: true,
  },
  picked_up: null,
  working: null,
  finished: null,
  needs_you: null,
};

/** The task states the app reports for a hand-off, and the stage each one is.
 *  A hand-off is never run by Polyphonic, so the run states have no row. */
export const HANDOFF_STAGE_BY_STATE: Readonly<
  Record<RuntimeTaskState, HandoffStage | null>
> = {
  queued: "sending",
  awaiting_native: "delivered",
  interrupted: "not_confirmed",
  failed: "not_delivered",
  active: null,
  stopping: null,
  succeeded: null,
  stopped: null,
};

/** The label the app makes up when it knows no session name. */
const MADE_UP_SESSION_LABEL = /^(?:claude code|codex) session [0-9a-f]{8}$/i;

export type HandoffRow = {
  taskId: string;
  stage: HandoffStage;
  word: string;
  tone: HandoffTone;
  /** "Claude Code" or "Codex". */
  app: string;
  /** "Claude Code · {the session's name}", or the app's name alone: what a
   *  screen reader hears and the buttons' names are made of. */
  label: string;
  /** What the row shows: the session's name alone (the mark already names
   *  the app), or the app's name when the session has none. */
  shown: string;
  runtimeFamily: RuntimeTaskProjection["runtimeFamily"];
  canOpen: boolean;
  canRetry: boolean;
  dismissable: boolean;
  problem: boolean;
  leavesOnNextMessage: boolean;
  /** When the app last changed this hand-off, in milliseconds. */
  changedAt: number;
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

/** The row a hand-off draws, or null when it draws none. */
export function handoffRow(task: RuntimeTaskProjection): HandoffRow | null {
  if (!isRuntimeTaskHandoff(task)) return null;
  const stage = HANDOFF_STAGE_BY_STATE[task.state];
  const row = stage ? HANDOFF_STAGE_ROWS[stage] : null;
  if (!stage || !row) return null;
  const app = task.runtimeFamily === "codex" ? "Codex" : "Claude Code";
  const name = handoffSessionName(task.targetLabel);
  return {
    taskId: task.taskId,
    stage,
    word: row.word,
    tone: row.tone,
    app,
    label: name ? `${app} · ${name}` : app,
    shown: name ?? app,
    runtimeFamily: task.runtimeFamily,
    // The app can open only a Codex chat it sent to (open_runtime_task_native_session).
    canOpen:
      task.runtimeFamily === "codex" &&
      task.controlOwner === "native_app" &&
      task.operation === "send_message" &&
      Boolean(task.providerSessionId?.trim()),
    canRetry: stage === "not_delivered" && task.canRetry,
    dismissable: row.dismissable,
    problem: row.problem,
    leavesOnNextMessage: row.leavesOnNextMessage,
    changedAt: Date.parse(task.updatedAt),
  };
}

/** What a dismissal remembers of a hand-off: its state and failure, hashed so
 *  no diagnostic text is kept (the notices' own revision). */
export function handoffRevision(task: RuntimeTaskProjection): string {
  return taskNoticeRevision(task);
}

/**
 * Whether a dismissal still covers the hand-off. It covers the hand-off only
 * in the state it was dismissed in: a later change to a state that wants a
 * glance (Not sure it arrived, Not delivered, or a different failure) brings the row
 * back, once; a change to a calm state does not.
 */
export function handoffStillDismissed(
  row: Pick<HandoffRow, "problem">,
  dismissedRevision: string | null | undefined,
  currentRevision: string,
): boolean {
  if (!dismissedRevision) return false;
  return dismissedRevision === currentRevision || !row.problem;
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
 * The rows the conversation shows, oldest first so a row never moves.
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
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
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

/**
 * Each row's name for its buttons, unique among the rows showing: the label
 * (with the session's name when there is one); where two are equal, the state
 * word after it; where still equal, a count in the order they show.
 */
export function handoffAccessibleNames(
  rows: readonly HandoffRow[],
): Map<string, string> {
  const repeated = (names: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    return (name: string) => (counts.get(name) ?? 0) > 1;
  };
  const labels = rows.map((row) => row.label);
  const labelRepeats = repeated(labels);
  const withWord = rows.map((row, index) =>
    labelRepeats(labels[index]) ? `${row.label}, ${row.word}` : row.label,
  );
  const wordRepeats = repeated(withWord);
  const seen = new Map<string, number>();
  const names = new Map<string, string>();
  rows.forEach((row, index) => {
    const name = withWord[index];
    if (!wordRepeats(name)) {
      names.set(row.taskId, name);
      return;
    }
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    names.set(row.taskId, `${name}, ${count}`);
  });
  return names;
}
