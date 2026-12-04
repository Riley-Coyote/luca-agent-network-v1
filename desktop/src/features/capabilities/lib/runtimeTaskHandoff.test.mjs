import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HANDOFF_STAGE_BY_STATE,
  HANDOFF_STAGE_ROWS,
  handoffAnnouncement,
  handoffRow,
  handoffSessionName,
  ownerWroteSince,
  visibleHandoffRows,
} from "./runtimeTaskHandoff.ts";

function task(overrides = {}) {
  return {
    taskId: "handoff-1",
    conversationId: "conversation-1",
    residentPubkey: "synthetic-resident",
    runtimeFamily: "claude_code",
    summary: "Pass the release note along",
    workingFolder: "/synthetic/exact-project",
    permissionMode: "normal",
    operation: "send_message",
    controlOwner: "native_app",
    targetLabel: "Claude Code session 95695a4c",
    state: "queued",
    providerSessionId: "4b1c0f9e-1111-4222-8333-944445555666",
    currentStep: null,
    completedSteps: 0,
    steps: [],
    startedAt: "2026-12-04T12:00:00.000Z",
    updatedAt: "2026-12-04T12:00:00.000Z",
    completedAt: null,
    error: null,
    canRetry: false,
    retryOfTaskId: null,
    ...overrides,
  };
}

const visibleOptions = {
  dismissed: new Set(),
  latestOwnerMessageSeconds: null,
  currentProblem: () => true,
};

describe("the hand-off row table", () => {
  it("maps each state the app reports for a send to one word", () => {
    const words = Object.fromEntries(
      ["queued", "awaiting_native", "interrupted", "failed"].map((state) => [
        state,
        handoffRow(task({ state }))?.word,
      ]),
    );
    assert.deepEqual(words, {
      queued: "Sending…",
      awaiting_native: "Delivered",
      interrupted: "Not confirmed",
      failed: "Not delivered",
    });
  });

  it("maps a failed send to Not delivered, with Retry only when the app says it can retry", () => {
    assert.equal(HANDOFF_STAGE_BY_STATE.failed, "not_delivered");
    assert.equal(HANDOFF_STAGE_ROWS.not_delivered?.word, "Not delivered");
    assert.equal(handoffRow(task({ state: "failed" }))?.canRetry, false);
    assert.equal(
      handoffRow(task({ state: "failed", canRetry: true }))?.canRetry,
      true,
    );
    assert.equal(
      handoffRow(task({ state: "interrupted", canRetry: true }))?.canRetry,
      false,
    );
  });

  it("keeps named places for later stages that nothing produces yet", () => {
    for (const stage of ["picked_up", "working", "finished", "needs_you"]) {
      assert.ok(stage in HANDOFF_STAGE_ROWS);
      assert.equal(HANDOFF_STAGE_ROWS[stage], null);
    }
    const produced = new Set(Object.values(HANDOFF_STAGE_BY_STATE));
    for (const stage of ["picked_up", "working", "finished", "needs_you"])
      assert.equal(produced.has(stage), false);
  });

  it("draws no row for the run states and none for Polyphonic's own work", () => {
    for (const state of ["active", "stopping", "succeeded", "stopped"])
      assert.equal(handoffRow(task({ state })), null);
    for (const operation of ["new_task", "continue_session"])
      assert.equal(
        handoffRow(task({ operation, controlOwner: "polyphonic" })),
        null,
      );
  });

  it("never draws the made-up session label", () => {
    assert.equal(handoffSessionName("Claude Code session 95695a4c"), null);
    assert.equal(handoffSessionName("Codex session 0a1b2c3d"), null);
    assert.equal(handoffSessionName("  "), null);
    assert.equal(handoffSessionName(null), null);
    assert.equal(handoffSessionName("Release notes"), "Release notes");
    assert.equal(handoffRow(task())?.label, "Claude Code");
    assert.equal(
      handoffRow(task({ targetLabel: "Release notes" }))?.label,
      "Claude Code · Release notes",
    );
    assert.equal(
      handoffRow(task({ runtimeFamily: "codex", targetLabel: null }))?.label,
      "Codex",
    );
  });

  it("offers Open only for a Codex chat the app can open", () => {
    assert.equal(
      handoffRow(task({ state: "awaiting_native" }))?.canOpen,
      false,
    );
    assert.equal(
      handoffRow(task({ state: "awaiting_native", runtimeFamily: "codex" }))
        ?.canOpen,
      true,
    );
    assert.equal(
      handoffRow(
        task({
          state: "awaiting_native",
          runtimeFamily: "codex",
          providerSessionId: null,
        }),
      )?.canOpen,
      false,
    );
  });

  it("lets only settled rows be dismissed", () => {
    assert.equal(handoffRow(task())?.dismissable, false);
    for (const state of ["awaiting_native", "interrupted", "failed"])
      assert.equal(handoffRow(task({ state }))?.dismissable, true);
  });
});

describe("which hand-off rows the conversation shows", () => {
  const delivered = task({
    state: "awaiting_native",
    updatedAt: "2026-12-04T12:03:10.400Z",
  });

  it("keeps a delivered row until the owner's next message", () => {
    const deliveredSecond = Math.floor(Date.parse(delivered.updatedAt) / 1000);
    assert.equal(ownerWroteSince(delivered, null), false);
    assert.equal(ownerWroteSince(delivered, deliveredSecond - 1), false);
    assert.equal(ownerWroteSince(delivered, deliveredSecond), true);
    assert.equal(visibleHandoffRows([delivered], visibleOptions).length, 1);
    assert.equal(
      visibleHandoffRows([delivered], {
        ...visibleOptions,
        latestOwnerMessageSeconds: deliveredSecond + 5,
      }).length,
      0,
    );
  });

  it("keeps a failed or unconfirmed row past the next message until dismissed", () => {
    const unconfirmed = task({ taskId: "u", state: "interrupted" });
    const notDelivered = task({ taskId: "n", state: "failed" });
    const later = Math.floor(Date.now() / 1000) + 60;
    const shown = visibleHandoffRows([unconfirmed, notDelivered], {
      ...visibleOptions,
      latestOwnerMessageSeconds: later,
    });
    assert.deepEqual(
      shown.map((row) => row.word),
      ["Not confirmed", "Not delivered"],
    );
    assert.equal(
      visibleHandoffRows([unconfirmed], {
        ...visibleOptions,
        dismissed: new Set(["u"]),
      }).length,
      0,
    );
    assert.equal(
      visibleHandoffRows([unconfirmed], {
        ...visibleOptions,
        currentProblem: () => false,
      }).length,
      0,
    );
  });

  it("lists rows oldest first, so a row never moves", () => {
    const rows = visibleHandoffRows(
      [
        task({ taskId: "second", startedAt: "2026-12-04T12:05:00.000Z" }),
        task({ taskId: "first", startedAt: "2026-12-04T12:01:00.000Z" }),
      ],
      visibleOptions,
    );
    assert.deepEqual(
      rows.map((row) => row.taskId),
      ["first", "second"],
    );
  });

  it("announces a row once when it appears or its word changes", () => {
    const sending = handoffRow(task());
    const deliveredRow = handoffRow(task({ state: "awaiting_native" }));
    assert.equal(
      handoffAnnouncement(new Map(), [sending]),
      "Claude Code: Sending…",
    );
    assert.equal(
      handoffAnnouncement(new Map([["handoff-1", "Sending…"]]), [sending]),
      "",
    );
    assert.equal(
      handoffAnnouncement(new Map([["handoff-1", "Sending…"]]), [deliveredRow]),
      "Claude Code: Delivered",
    );
  });
});
