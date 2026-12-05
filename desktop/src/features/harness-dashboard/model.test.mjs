import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canStopHarnessTask,
  findInitialHarnessRow,
  harnessDraftKey,
  harnessComposerAudience,
  harnessConnectionReason,
  harnessConnectionView,
  harnessFinishedLabel,
  harnessTaskLine,
  harnessTaskUsage,
  harnessTimeLabel,
  canOpenHarnessTask,
  isHarnessRowOpen,
  projectHarnessRows,
  reconcileHarnessSelection,
  taskPresentation,
} from "./model.ts";
import {
  captureHarnessDispatch,
  createHarnessRequestGate,
  harnessSnapshotForKey,
  isHarnessSelectionCurrent,
} from "./requestGuard.ts";
import { resolveFixedAudience } from "../messages/ui/fixedAudiencePlan.ts";

function task(overrides = {}) {
  return {
    taskId: "task-a",
    conversationId: "conversation-a",
    residentPubkey: "resident-a",
    runtimeFamily: "claude_code",
    summary: "Check the focused fixture",
    workingFolder: "/synthetic/project",
    permissionMode: "normal",
    state: "active",
    providerSessionId: "provider-session-a",
    currentStep: null,
    completedSteps: 0,
    steps: [],
    startedAt: "2026-11-07T10:00:00Z",
    updatedAt: "2026-11-07T10:01:00Z",
    completedAt: null,
    error: null,
    canRetry: false,
    retryOfTaskId: null,
    ...overrides,
  };
}

function session(overrides = {}) {
  return {
    selectionKey: "stable-native-a",
    sessionId: "short-lived-session-a",
    title: "Claude Code session",
    workspace: "project",
    workingFolder: "/synthetic/project",
    updatedAt: "2026-11-07T10:01:00Z",
    routing: "saved_claude",
    liveState: "saved",
    canSend: false,
    canContinue: true,
    latestTaskId: null,
    reason: null,
    ...overrides,
  };
}

function catalogue(sessions) {
  return {
    runtimeFamily: "claude_code",
    sourceId: "source-a",
    sessions,
    truncated: false,
    notice: null,
  };
}

describe("harness workspace projection", () => {
  it("uses the canonical initiating resident as a valid fixed composer audience", () => {
    const resident = "a".repeat(64);
    assert.deepEqual(resolveFixedAudience(harnessComposerAudience(resident)), [
      resident,
    ]);
    assert.throws(
      () => resolveFixedAudience(harnessComposerAudience(null)),
      /valid fixed recipient/,
    );
    assert.throws(
      () => resolveFixedAudience(harnessComposerAudience("invalid")),
      /valid fixed recipient/,
    );
  });
  it("never infers live work from a recently modified transcript", () => {
    const [row] = projectHarnessRows(
      "claude_code",
      catalogue([session({ updatedAt: "2099-01-01T00:00:00Z" })]),
      [],
    );
    assert.equal(row.state, "saved");
    assert.equal(row.word, null);
    assert.equal(isHarnessRowOpen(row), false);
  });

  it("does not put unknown activity or old completed receipts under Open now", () => {
    const rows = projectHarnessRows(
      "claude_code",
      catalogue([session({ liveState: "unknown" })]),
      [task({ state: "succeeded" })],
    );
    assert.equal(rows.some(isHarnessRowOpen), false);
    const [live] = projectHarnessRows(
      "claude_code",
      catalogue([session({ liveState: "live" })]),
      [],
    );
    assert.equal(isHarnessRowOpen(live), true);
    assert.equal(live.word, "Open now");
  });

  it("says what a running task held on the person waits on (WP-74, WP-80)", () => {
    const [waiting] = projectHarnessRows(
      "claude_code",
      null,
      [task()],
      () => "permission",
    );
    assert.equal(waiting.word, "Needs your OK");
    assert.equal(waiting.state, "waiting");
    const [asked] = projectHarnessRows(
      "claude_code",
      null,
      [task()],
      () => "question",
    );
    assert.equal(asked.word, "Has a question");
    const [running] = projectHarnessRows("claude_code", null, [task()]);
    assert.equal(running.word, "Working");
  });

  it("says a listed session's own activity, needs-you first (WP-80)", () => {
    const word = (activity, needsYouKind, tasks = []) =>
      projectHarnessRows(
        "claude_code",
        catalogue([session({ liveState: "live", activity, needsYouKind })]),
        tasks,
      )[0].word;
    assert.equal(word("working"), "Working");
    assert.equal(word("needs_you", "permission"), "Needs your OK");
    assert.equal(word("needs_you", "question"), "Has a question");
    assert.equal(word("needs_you", "other"), "Needs you");
    // Idle prints nothing of its own: the group word stays.
    assert.equal(word("idle"), "Open now");
  });

  it("names a row by its real title, else by its folder, never a made-up name (WP-74)", () => {
    const [untitled, titled, automated] = projectHarnessRows(
      "claude_code",
      catalogue([
        session({
          title: "Claude Code session 95695a4c",
          workspace: "",
          workingFolder: "/synthetic/quiet-hours",
          updatedAt: "2026-11-07T10:03:00Z",
        }),
        session({
          selectionKey: "titled",
          title: "Fix the quiet hours",
          titled: true,
          updatedAt: "2026-11-07T10:02:00Z",
        }),
        session({
          selectionKey: "automated",
          automated: true,
          liveState: "live",
          updatedAt: "2026-11-07T10:01:00Z",
        }),
      ]),
      [],
    );
    assert.equal(untitled.title, "quiet-hours");
    assert.equal(untitled.titled, false);
    assert.equal(titled.title, "Fix the quiet hours");
    assert.equal(titled.titled, true);
    assert.equal(automated.automated, true);
    assert.equal(untitled.automated, false);
  });

  it("says when, the way a chat list does (WP-74)", () => {
    const now = new Date(2026, 11, 4, 15, 30);
    const at = (day, hour, minute) =>
      new Date(2026, 11, day, hour, minute).toISOString();
    assert.equal(harnessTimeLabel(at(4, 15, 12), now), "3:12 pm");
    assert.equal(harnessTimeLabel(at(4, 0, 5), now), "12:05 am");
    assert.equal(harnessTimeLabel(at(3, 9, 0), now), "Yesterday");
    assert.equal(
      harnessTimeLabel(at(1, 9, 0), now),
      new Date(2026, 11, 1).toLocaleDateString("en-US", { weekday: "long" }),
    );
    assert.equal(
      harnessTimeLabel(at(20, 9, 0).replace("-12-", "-11-"), now),
      "Nov 20",
    );
    assert.equal(
      harnessTimeLabel(new Date(2025, 11, 3, 9, 0).toISOString(), now),
      "Dec 3, 2025",
    );
    assert.equal(harnessTimeLabel(null, now), "");
    assert.equal(harnessTimeLabel("never", now), "");
  });

  it("keeps every message sent into a listed session in that session's row (WP-74)", () => {
    const first = task({
      taskId: "send-1",
      summary: "Same again.",
      controlOwner: "native_app",
      operation: "send_message",
      state: "awaiting_native",
      targetSessionRef: "short-lived-session-a",
      updatedAt: "2026-11-07T10:02:00Z",
    });
    const second = {
      ...first,
      taskId: "send-2",
      updatedAt: "2026-11-07T10:03:00Z",
    };
    // The list joined the newest; the older one still belongs to the session.
    const rows = projectHarnessRows(
      "claude_code",
      catalogue([session({ latestTaskId: "send-2" })]),
      [first, second],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].task?.taskId, "send-2");
    // Before the list knows of a send, the session's row holds it too.
    const early = projectHarnessRows("claude_code", catalogue([session()]), [
      first,
    ]);
    assert.equal(early.length, 1);
    assert.equal(early[0].task?.taskId, "send-1");
    // Same app id as the joined task: held by that row too.
    const byApp = projectHarnessRows(
      "claude_code",
      catalogue([session({ latestTaskId: "send-2" })]),
      [{ ...first, targetSessionRef: "an-old-ref" }, second],
    );
    assert.equal(byApp.length, 1);
    // A new task no listed session holds keeps its own row.
    const fresh = projectHarnessRows("claude_code", catalogue([session()]), [
      task({ taskId: "new-1", providerSessionId: null }),
    ]);
    assert.equal(fresh.length, 2);
  });

  it("draws the live line only for a task Polyphonic runs (WP-74)", () => {
    const now = new Date(2026, 11, 4, 15, 30);
    assert.equal(harnessTaskLine(task(), now), "Working");
    assert.equal(harnessTaskLine(task({ state: "stopping" }), now), "Stopping");
    assert.equal(
      harnessTaskLine(
        task({
          state: "succeeded",
          completedAt: new Date(2026, 11, 4, 15, 12).toISOString(),
        }),
        now,
      ),
      "Finished · 3:12 pm",
    );
    assert.equal(harnessTaskLine(task({ state: "stopped" }), now), "Stopped");
    assert.equal(
      harnessTaskLine(task({ state: "interrupted" }), now),
      "Stopped when the app closed",
    );
    assert.equal(
      harnessTaskLine(task({ state: "failed" }), now),
      "Hit an error",
    );
    // Held for the person's approval: never "Working".
    assert.equal(harnessTaskLine(task(), now, "permission"), "Needs your OK");
    assert.equal(
      harnessTaskLine(task({ state: "queued" }), now, "permission"),
      "Needs your OK",
    );
    assert.equal(
      harnessTaskLine(task({ state: "stopping" }), now, "permission"),
      "Stopping",
    );
    assert.equal(
      harnessTaskLine(
        task({ state: "awaiting_native", controlOwner: "native_app" }),
        now,
      ),
      null,
    );
    assert.equal(harnessTaskLine(null, now), null);
  });

  it("offers Open only where the other app can open that chat today (WP-74)", () => {
    const handed = task({
      runtimeFamily: "codex",
      controlOwner: "native_app",
      operation: "send_message",
      state: "awaiting_native",
    });
    assert.equal(canOpenHarnessTask(handed), true);
    assert.equal(
      canOpenHarnessTask({ ...handed, providerSessionId: null }),
      false,
    );
    assert.equal(
      canOpenHarnessTask({ ...handed, runtimeFamily: "claude_code" }),
      false,
    );
    assert.equal(canOpenHarnessTask(task()), false);
    assert.equal(canOpenHarnessTask(null), false);
  });

  it("shows only the selected runtime and keeps similarly named targets separate", () => {
    const rows = projectHarnessRows(
      "claude_code",
      catalogue([session({ title: "Check the focused fixture" })]),
      [task(), task({ taskId: "codex-task", runtimeFamily: "codex" })],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.session)?.task, null);
    assert.ok(!rows.some((row) => row.task?.runtimeFamily === "codex"));
  });

  it("joins only a natively resolved exact task and uses its real lifecycle", () => {
    const rows = projectHarnessRows(
      "claude_code",
      catalogue([session({ latestTaskId: "task-a" })]),
      [task({ state: "stopping" })],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].task.taskId, "task-a");
    assert.equal(rows[0].word, "Stopping");
  });

  it("preserves row and draft identity when dispatch leases rotate", () => {
    assert.notEqual(
      harnessDraftKey(
        "claude_code",
        "same-dm",
        "luca",
        "same-session",
        "owner:relay-a",
      ),
      harnessDraftKey(
        "claude_code",
        "same-dm",
        "luca",
        "same-session",
        "owner:relay-b",
      ),
    );
    const first = projectHarnessRows(
      "claude_code",
      catalogue([session()]),
      [],
    )[0];
    const refreshed = projectHarnessRows(
      "claude_code",
      catalogue([session({ sessionId: "new-lease-a" })]),
      [],
    )[0];
    assert.equal(first.id, refreshed.id);
    assert.equal(
      harnessDraftKey("claude_code", "home-a", "luca", first.id),
      harnessDraftKey("claude_code", "home-a", "luca", refreshed.id),
    );
    assert.notEqual(
      harnessDraftKey("claude_code", "home-a", "luca", first.id),
      harnessDraftKey("codex", "home-a", "luca", first.id),
    );
    assert.notEqual(
      harnessDraftKey("claude_code", "home-a", "luca", first.id),
      harnessDraftKey("claude_code", "home-b", "luca", first.id),
    );
  });

  it("resolves exact Home deep links without falling back to another row", () => {
    const rows = projectHarnessRows(
      "claude_code",
      catalogue([session({ latestTaskId: "task-a" })]),
      [task()],
    );
    assert.equal(
      findInitialHarnessRow(rows, "task-a")?.session.selectionKey,
      "stable-native-a",
    );
    assert.equal(
      findInitialHarnessRow(rows, undefined, "short-lived-session-a")?.id,
      rows[0].id,
    );
    assert.equal(
      findInitialHarnessRow(rows, undefined, "stable-native-a")?.id,
      rows[0].id,
    );
    assert.equal(findInitialHarnessRow(rows, "missing"), null);
  });

  it("retains a selected receipt when its exact native session arrives later", () => {
    const initial = projectHarnessRows("claude_code", null, [task()]);
    const refreshed = projectHarnessRows(
      "claude_code",
      catalogue([session({ latestTaskId: "task-a" })]),
      [task()],
    );
    assert.equal(
      reconcileHarnessSelection(refreshed, initial[0].id, initial[0])?.id,
      "session:stable-native-a",
    );
    assert.equal(
      reconcileHarnessSelection(refreshed, "missing", initial[0]),
      null,
    );
    assert.equal(reconcileHarnessSelection(refreshed, null, initial[0]), null);
  });

  it("keeps a selected session's task when the session leaves the list (WP-72)", () => {
    const joined = projectHarnessRows(
      "claude_code",
      catalogue([session({ latestTaskId: "task-a" })]),
      [task()],
    );
    assert.equal(joined[0].id, "session:stable-native-a");
    // The session row alone held the link to its task.
    const sessionOnly = { ...joined[0], task: null };
    const finished = projectHarnessRows("claude_code", catalogue([]), [
      task({ state: "succeeded", completedAt: "2026-11-07T10:05:00Z" }),
    ]);
    assert.equal(
      reconcileHarnessSelection(finished, sessionOnly.id, sessionOnly)?.id,
      "task:task-a",
    );
    // A session with no task that leaves the list is gone, not replaced.
    const unrelated = projectHarnessRows(
      "claude_code",
      catalogue([session()]),
      [],
    )[0];
    assert.equal(
      reconcileHarnessSelection(finished, unrelated.id, unrelated),
      null,
    );
  });

  it("says when a finished task finished, and nothing while it runs (WP-72)", () => {
    assert.equal(harnessFinishedLabel(task()), null);
    assert.equal(harnessFinishedLabel(null), null);
    assert.equal(
      typeof harnessFinishedLabel(
        task({ state: "succeeded", completedAt: "2026-11-07T10:05:00Z" }),
      ),
      "string",
    );
    assert.equal(
      harnessFinishedLabel(task({ state: "succeeded", completedAt: "never" })),
      null,
    );
  });

  it("separates an unchecked connection from one that needs attention (WP-72)", () => {
    const claude = {
      statusId: "claude",
      runtimeId: "claude_code",
      label: "Claude Code",
      executable: null,
      version: null,
      readiness: "ready",
      authentication: "ready",
      lastVerifiedAt: null,
      reason: null,
    };
    assert.equal(
      harnessConnectionView("claude_code", null, true).state,
      "checking",
    );
    assert.equal(
      harnessConnectionView("claude_code", [], false).state,
      "unchecked",
    );
    assert.equal(
      harnessConnectionView(
        "claude_code",
        [{ ...claude, runtimeId: "codex" }],
        false,
      ).state,
      "unchecked",
    );
    assert.equal(
      harnessConnectionView("claude_code", [claude], false).state,
      "ready",
    );
    const signedOut = { ...claude, authentication: "required" };
    assert.equal(
      harnessConnectionView("claude_code", [signedOut], true).state,
      "attention",
    );
    assert.equal(harnessConnectionReason(claude), null);
    assert.equal(
      harnessConnectionReason(signedOut),
      "Sign in to Claude Code on this Mac.",
    );
    assert.equal(
      harnessConnectionReason({ ...signedOut, reason: "Signed out." }),
      "Signed out.",
    );
    assert.match(
      harnessConnectionReason({ ...claude, authentication: "unknown" }) ?? "",
      /sign-in check/,
    );
  });

  it("does not represent native queue acceptance as completion or local stop control", () => {
    const native = task({
      state: "awaiting_native",
      controlOwner: "native_app",
    });
    assert.equal(taskPresentation(native).state, "waiting");
    assert.equal(taskPresentation(native).word, null);
    assert.equal(canStopHarnessTask(native), false);
    assert.equal(canStopHarnessTask(task()), true);
    assert.equal(canStopHarnessTask(task({ state: "stopping" })), false);
    assert.equal(canStopHarnessTask(task({ state: "succeeded" })), false);
  });

  it("a followed message whose session ended says so and is not open now", () => {
    const at = Date.parse("2026-11-07T10:02:00Z");
    const ended = task({
      state: "awaiting_native",
      controlOwner: "native_app",
      operation: "send_message",
      nativeProgress: { step: "finished", at },
    });
    assert.equal(taskPresentation(ended).word, "Finished");
    assert.equal(taskPresentation(ended).words?.short, "Finished");
    assert.equal(isHarnessRowOpen({ session: null, task: ended }), false);
    const working = task({
      state: "awaiting_native",
      controlOwner: "native_app",
      operation: "send_message",
      nativeProgress: { step: "working", at },
    });
    assert.equal(taskPresentation(working).word, null);
    assert.equal(isHarnessRowOpen({ session: null, task: working }), true);
  });

  it("reports only known owned durations and no inferred account usage", () => {
    const usage = harnessTaskUsage(
      [
        task({ state: "succeeded", completedAt: "2026-11-07T10:02:00Z" }),
        task({
          taskId: "native",
          controlOwner: "native_app",
          state: "awaiting_native",
        }),
        task({ taskId: "unknown", state: "interrupted", completedAt: null }),
        task({ taskId: "invalid", state: "succeeded", completedAt: "invalid" }),
      ],
      Date.parse("2026-11-07T10:20:00Z"),
    );
    assert.equal(usage.total, 4);
    assert.equal(usage.durationMs, 120_000);
    assert.equal(usage.timedTasks, 1);
    assert.equal(usage.working, 0);
    assert.equal("cost" in usage, false);
    assert.equal("allowance" in usage, false);
  });
});

describe("harness async selection guards", () => {
  it("drops an old transcript response after rapid A to B to A selection", async () => {
    const gate = createHarnessRequestGate();
    const firstA = gate.begin();
    const b = gate.begin();
    const secondA = gate.begin();
    await Promise.resolve();
    assert.equal(firstA(), false);
    assert.equal(b(), false);
    assert.equal(secondA(), true);
  });

  it("invalidates reads on refresh, hidden view or unmount", () => {
    const gate = createHarnessRequestGate();
    const reading = gate.begin();
    gate.invalidate();
    assert.equal(reading(), false);
    const next = gate.begin();
    gate.dispose();
    assert.equal(next(), false);
  });

  it("hides mismatched data in the frame before effect cleanup", () => {
    const a = {
      key: "session:a",
      value: { messages: ["A"] },
      error: null,
      loading: false,
    };
    assert.equal(harnessSnapshotForKey(a, "session:b").value, null);
    assert.equal(harnessSnapshotForKey(a, "session:a").value.messages[0], "A");
  });

  it("cannot submit an unmounted or switched composer to the new selection", () => {
    assert.equal(
      isHarnessSelectionCurrent("session:a", "session:b", true),
      false,
    );
    assert.equal(
      isHarnessSelectionCurrent("session:a", "session:a", false),
      false,
    );
    assert.equal(
      isHarnessSelectionCurrent("session:a", "session:a", true),
      true,
    );
  });

  it("freezes exact runtime, native handles and folder before async dispatch", async () => {
    const input = {
      conversationId: "home-a",
      residentPubkey: "luca",
      runtimeFamily: "claude_code",
      prompt: "Follow up",
      summary: "Follow up",
      workingFolder: "/synthetic/a",
      permissionMode: "normal",
      operation: "send_message",
      sourceId: "source-a",
      sessionId: "session-a",
    };
    const captured = captureHarnessDispatch(input);
    input.runtimeFamily = "codex";
    input.sourceId = "source-b";
    input.sessionId = "session-b";
    input.workingFolder = "/synthetic/b";
    await Promise.resolve();
    assert.equal(captured.runtimeFamily, "claude_code");
    assert.equal(captured.sourceId, "source-a");
    assert.equal(captured.sessionId, "session-a");
    assert.equal(captured.workingFolder, "/synthetic/a");
    assert.equal(Object.isFrozen(captured), true);
  });
});
