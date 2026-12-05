import type {
  HarnessRuntimeFamily,
  HarnessSession,
  HarnessSessionList,
} from "@/shared/api/tauriHarnessDashboard";
import type { RuntimeConnectionStatusV1 } from "@/shared/api/tauriMcp";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import {
  type FollowedWords,
  type NeedsYouKind,
  runtimeTaskWords,
  sessionActivityWords,
} from "@/features/capabilities/lib/followedWords";

export type HarnessRowState =
  | "working"
  | "waiting"
  | "ready"
  | "saved"
  | "failed"
  | "unknown";

export type HarnessRow = {
  id: string;
  /** The row's name: a session's own title, else its folder's name. */
  title: string;
  /** True when the name is a real title, so the folder is worth saying too. */
  titled: boolean;
  /** A one-shot run a program started; listed apart, never as open work. */
  automated: boolean;
  workspace: string;
  workingFolder: string;
  updatedAt: string | null;
  state: HarnessRowState;
  /** The row's one state word, only when there is something to say. */
  word: string | null;
  /** The mapping's words behind `word`, for the shared tag. */
  words: FollowedWords | null;
  session: HarnessSession | null;
  task: RuntimeTaskProjection | null;
};

/** A task the other app runs: Polyphonic only handed it a message. */
function nativeOwned(task: RuntimeTaskProjection): boolean {
  return task.controlOwner === "native_app" || task.state === "awaiting_native";
}

/**
 * Lifecycle comes from a receipt or an explicit native live signal, never
 * mtime. The words are the one mapping's (`followedWords.ts`, WP-80). A
 * message handed to the other app has none of its own here (its session's
 * own activity speaks for the row). A running task that is waiting on the
 * person says what it waits on ("Needs your OK"), never "Working".
 */
export function taskPresentation(
  task: RuntimeTaskProjection,
  needsYou: NeedsYouKind | null = null,
): {
  state: HarnessRowState;
  word: string | null;
  words: FollowedWords | null;
} {
  if (nativeOwned(task))
    return {
      state:
        task.state === "failed" || task.state === "interrupted"
          ? "failed"
          : "waiting",
      word: null,
      words: null,
    };
  const words = runtimeTaskWords(task, { needsYou });
  const state: HarnessRowState =
    words?.tone === "asks"
      ? "waiting"
      : task.state === "queued" ||
          task.state === "active" ||
          task.state === "stopping"
        ? "working"
        : task.state === "failed" || task.state === "interrupted"
          ? "failed"
          : "ready";
  return { state, word: words?.word ?? null, words };
}

/**
 * The live line for a task Polyphonic runs: the mapping's whole tag, its
 * ending's time included. Null for a message handed to the other app.
 */
export function harnessTaskLine(
  task: RuntimeTaskProjection | null,
  now = new Date(),
  needsYou: NeedsYouKind | null = null,
): string | null {
  if (!task || nativeOwned(task)) return null;
  return runtimeTaskWords(task, { needsYou, now })?.tag ?? null;
}

/**
 * When a row last changed, the way a chat list says it: today "3:12 pm",
 * yesterday "Yesterday", this week the weekday, else "Dec 3", and in another
 * year "Dec 3, 2025".
 */
export function harnessTimeLabel(
  value: string | null,
  now = new Date(),
): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const startOfDay = (each: Date) =>
    new Date(each.getFullYear(), each.getMonth(), each.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days <= 0) {
    const hours = date.getHours();
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "am" : "pm"}`;
  }
  if (days === 1) return "Yesterday";
  if (days < 7) return date.toLocaleDateString("en-US", { weekday: "long" });
  // Another year carries its year: "Dec 3, 2025".
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** Two messages say the same when their words match, spacing aside. */
export function sameHarnessWords(left: string, right: string): boolean {
  const words = (text: string) => text.trim().replace(/\s+/g, " ");
  return words(left) === words(right);
}

/** Where a session's messages were left: at the newest, or at a place. */
export type HarnessPlace = { atNewest: boolean; scrollTop: number };

/** Only a Codex chat that Polyphonic handed a message can be opened there today. */
export function canOpenHarnessTask(
  task: RuntimeTaskProjection | null,
): task is RuntimeTaskProjection {
  return Boolean(
    task &&
      task.runtimeFamily === "codex" &&
      task.controlOwner === "native_app" &&
      task.operation === "send_message" &&
      task.providerSessionId,
  );
}

function workspaceName(folder: string): string {
  return (
    folder.split(/[\\/]/).filter(Boolean).at(-1) ?? "Working folder unavailable"
  );
}

/**
 * Only native-resolved task IDs may join a task to a catalogue session.
 * `waitingOnYou` says what a running task is held on for the person (an OK,
 * or a question it asked); such a task says so. A listed session's own
 * activity speaks for its row too (WP-80, Decided 5); where one says Working
 * and the other says it needs you, needs-you wins.
 */
export function projectHarnessRows(
  runtimeFamily: HarnessRuntimeFamily,
  catalogue: HarnessSessionList | null,
  tasks: readonly RuntimeTaskProjection[],
  waitingOnYou: (task: RuntimeTaskProjection) => NeedsYouKind | null = () =>
    null,
): HarnessRow[] {
  const runtimeTasks = tasks.filter(
    (task) => task.runtimeFamily === runtimeFamily,
  );
  const byTask = new Map(runtimeTasks.map((task) => [task.taskId, task]));
  const joined = new Set<string>();
  const rows: HarnessRow[] = [];
  if (catalogue?.runtimeFamily === runtimeFamily) {
    // A message sent into a listed session belongs to that session's row: the
    // task names the session it was sent to, or shares the other app's own
    // id with the task the list already joined to it. A task gets a row of
    // its own only when no listed session holds it.
    const latest = catalogue.sessions.map((session) =>
      session.latestTaskId ? (byTask.get(session.latestTaskId) ?? null) : null,
    );
    const owner = (task: RuntimeTaskProjection) =>
      catalogue.sessions.findIndex(
        (session, index) =>
          latest[index]?.taskId === task.taskId ||
          (Boolean(task.targetSessionRef) &&
            task.targetSessionRef === session.sessionId) ||
          (Boolean(task.providerSessionId) &&
            latest[index]?.providerSessionId === task.providerSessionId),
      );
    const held = catalogue.sessions.map(() => [] as RuntimeTaskProjection[]);
    for (const task of runtimeTasks) {
      const index = owner(task);
      if (index < 0) continue;
      joined.add(task.taskId);
      held[index]?.push(task);
    }
    catalogue.sessions.forEach((session, index) => {
      // The list's own join speaks for the row; before the list knows of a
      // send, the newest message sent into it does.
      const task =
        latest[index] ??
        [...(held[index] ?? [])].sort((left, right) =>
          right.updatedAt.localeCompare(left.updatedAt),
        )[0] ??
        null;
      const open = session.liveState === "live" ? "Open now" : null;
      const presented = task
        ? taskPresentation(task, waitingOnYou(task))
        : null;
      const activity = sessionActivityWords(
        session.activity,
        session.needsYouKind,
      );
      // One word: what wants the person wins, then the session's own word.
      const words =
        presented?.words?.tone === "asks"
          ? presented.words
          : (activity ?? presented?.words ?? null);
      const workspace =
        session.workspace || workspaceName(session.workingFolder);
      const titled = session.titled === true && Boolean(session.title.trim());
      rows.push({
        id: `session:${session.selectionKey}`,
        title: titled ? session.title : workspace,
        titled,
        automated: session.automated === true,
        workspace,
        workingFolder: session.workingFolder,
        updatedAt: task?.updatedAt ?? session.updatedAt,
        state:
          words?.tone === "asks"
            ? "waiting"
            : (presented?.state ??
              (session.liveState === "saved" ? "saved" : "unknown")),
        word: words?.word ?? open,
        words,
        session,
        task,
      });
    });
  }
  for (const task of runtimeTasks) {
    if (joined.has(task.taskId)) continue;
    rows.push({
      id: `task:${task.taskId}`,
      // The person's own words for the task are its title.
      title: task.summary,
      titled: true,
      automated: false,
      workspace: workspaceName(task.workingFolder),
      workingFolder: task.workingFolder,
      updatedAt: task.updatedAt,
      ...taskPresentation(task, waitingOnYou(task)),
      session: null,
      task,
    });
  }
  return rows.sort(
    (left, right) =>
      (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "") ||
      left.id.localeCompare(right.id),
  );
}

/** A deep link is an exact selection, not a request to create a conversation. */
export function findInitialHarnessRow(
  rows: readonly HarnessRow[],
  taskId?: string,
  sessionId?: string,
): HarnessRow | null {
  return (
    rows.find((row) =>
      taskId
        ? row.task?.taskId === taskId
        : sessionId
          ? row.session?.sessionId === sessionId ||
            row.session?.selectionKey === sessionId
          : false,
    ) ?? null
  );
}

/**
 * A receipt can acquire its original session after discovery catches up, and
 * a session row and its task are one thing for selection: when one leaves the
 * list, the other keeps the selection.
 */
export function reconcileHarnessSelection(
  rows: readonly HarnessRow[],
  selectedId: string | null,
  previous: HarnessRow | null,
): HarnessRow | null {
  if (!selectedId) return null;
  const exact = rows.find((row) => row.id === selectedId);
  if (exact) return exact;
  if (previous?.id !== selectedId) return null;
  const taskId = previous.task?.taskId ?? previous.session?.latestTaskId;
  return (
    rows.find(
      (row) =>
        previous.session &&
        row.session?.selectionKey === previous.session.selectionKey,
    ) ??
    rows.find(
      (row) =>
        Boolean(taskId) &&
        (row.task?.taskId === taskId || row.session?.latestTaskId === taskId),
    ) ??
    null
  );
}

/** When a finished task finished, for its record; null while it runs. */
export function harnessFinishedLabel(
  task: RuntimeTaskProjection | null,
  now = new Date(),
): string | null {
  if (
    !task?.completedAt ||
    !["succeeded", "stopped", "failed", "interrupted"].includes(task.state)
  )
    return null;
  const label = harnessTimeLabel(task.completedAt, now);
  return label === "Yesterday" ? "yesterday" : label || null;
}

/**
 * What the page may say about a runtime's connection. Only a real answer with
 * a row for this runtime is known; a failed or empty check is "unchecked",
 * never "needs attention".
 */
export type HarnessConnectionView =
  | { state: "checking" }
  | { state: "unchecked" }
  | { state: "ready"; runtimes: RuntimeConnectionStatusV1[] }
  | { state: "attention"; runtimes: RuntimeConnectionStatusV1[] };

/** True when an answer says something about this runtime. */
export function harnessConnectionKnown(
  runtimeFamily: HarnessRuntimeFamily,
  answer: readonly RuntimeConnectionStatusV1[] | null,
): boolean {
  return Boolean(answer?.some((each) => each.runtimeId === runtimeFamily));
}

export function harnessConnectionView(
  runtimeFamily: HarnessRuntimeFamily,
  answer: readonly RuntimeConnectionStatusV1[] | null,
  loading: boolean,
): HarnessConnectionView {
  const runtimes = (answer ?? []).filter(
    (each) => each.runtimeId === runtimeFamily,
  );
  if (!runtimes.length) return { state: loading ? "checking" : "unchecked" };
  return runtimes.some(
    (each) => each.readiness === "ready" && each.authentication === "ready",
  )
    ? { state: "ready", runtimes }
    : { state: "attention", runtimes };
}

/** The reason in words for a runtime that is not ready, never blank. */
export function harnessConnectionReason(
  runtime: RuntimeConnectionStatusV1,
): string | null {
  if (runtime.readiness === "ready" && runtime.authentication === "ready")
    return null;
  if (runtime.reason) return runtime.reason;
  if (runtime.authentication === "required")
    return `Sign in to ${runtime.label} on this Mac.`;
  if (runtime.readiness === "unavailable")
    return `${runtime.label} wasn’t found on this Mac.`;
  if (runtime.authentication === "unknown")
    return `${runtime.label} didn’t answer the sign-in check.`;
  return `${runtime.label} reported a problem without a reason.`;
}

export function harnessDraftKey(
  runtimeFamily: HarnessRuntimeFamily,
  conversationId: string | null,
  residentPubkey: string | null,
  rowId: string,
  ownerScope = "",
): string {
  return `harness-workspace:${JSON.stringify([runtimeFamily, conversationId, residentPubkey, rowId, ownerScope])}`;
}

/** Composer authority stays with the initiating resident; native onSend owns routing. */
export function harnessComposerAudience(
  residentPubkey: string | null,
): readonly string[] {
  return residentPubkey ? [residentPubkey] : [];
}

export function canStopHarnessTask(
  task: RuntimeTaskProjection | null,
): boolean {
  return Boolean(
    task &&
      task.controlOwner !== "native_app" &&
      (task.state === "active" || task.state === "queued"),
  );
}

/** "Open now" needs an explicit live session or an admitted nonterminal task. */
export function isHarnessRowOpen(row: HarnessRow): boolean {
  return (
    row.session?.liveState === "live" ||
    Boolean(
      row.task &&
        ["queued", "active", "stopping", "awaiting_native"].includes(
          row.task.state,
        ),
    )
  );
}

export function harnessTaskUsage(
  tasks: readonly RuntimeTaskProjection[],
  now = Date.now(),
) {
  let durationMs = 0;
  let timedTasks = 0;
  for (const task of tasks) {
    const start = Date.parse(task.startedAt);
    const end = task.completedAt
      ? Date.parse(task.completedAt)
      : task.state === "queued" ||
          task.state === "active" ||
          task.state === "stopping"
        ? now
        : Number.NaN;
    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end >= start &&
      task.controlOwner !== "native_app"
    ) {
      durationMs += end - start;
      timedTasks += 1;
    }
  }
  return {
    total: tasks.length,
    working: tasks.filter(
      (task) =>
        ["queued", "active", "stopping"].includes(task.state) &&
        task.controlOwner !== "native_app",
    ).length,
    completed: tasks.filter(
      (task) =>
        task.state === "succeeded" && task.controlOwner !== "native_app",
    ).length,
    durationMs,
    timedTasks,
  };
}

export function formatHarnessDuration(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    : `${minutes}m`;
}
