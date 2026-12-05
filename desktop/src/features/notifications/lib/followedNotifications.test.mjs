import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  followedNeeds,
  followedNotification,
  takeNewNeeds,
} from "./followedNotifications.ts";

const AT = Date.parse("2026-12-04T12:05:00.000Z");

function sent(overrides = {}) {
  return {
    taskId: "followed-1",
    conversationId: "conversation-1",
    residentPubkey: "synthetic-resident",
    runtimeFamily: "claude_code",
    summary: "Pass the release note along",
    workingFolder: "/synthetic/release-notes",
    permissionMode: "normal",
    operation: "send_message",
    controlOwner: "native_app",
    targetLabel: "Release notes",
    state: "awaiting_native",
    providerSessionId: null,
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

const asking = (kind, at = AT, overrides = {}) =>
  sent({
    nativeProgress: { step: "needs_you", needsYouKind: kind, at },
    ...overrides,
  });

describe("followed needs-you notifications", () => {
  it("finds only followed messages whose session needs you", () => {
    const needs = followedNeeds([
      asking("permission"),
      sent({ taskId: "working", nativeProgress: { step: "working", at: AT } }),
      sent({ taskId: "delivered" }),
      sent({
        taskId: "own",
        controlOwner: "polyphonic",
        operation: "new_task",
        state: "active",
      }),
    ]);
    assert.deepEqual(
      needs.map((need) => [need.taskId, need.kind]),
      [["followed-1", "permission"]],
    );
  });

  it("says the session, what it waits on and where, never its content", () => {
    const words = (kind, overrides) =>
      followedNotification(followedNeeds([asking(kind, AT, overrides)])[0]);
    assert.deepEqual(words("permission"), {
      title: "Release notes needs your OK",
      body: "In Claude Code. Luca is following it.",
    });
    assert.equal(words("question").title, "Release notes has a question");
    assert.equal(words("other").title, "Release notes needs you");
    // An untitled session is named by its folder, never its made-up label.
    assert.equal(
      words("permission", { targetLabel: "Claude Code session 1a2b3c4d" })
        .title,
      "release-notes needs your OK",
    );
    assert.equal(
      words("permission", { runtimeFamily: "codex" }).body,
      "In Codex. Luca is following it.",
    );
  });

  it("tells once per occurrence, and never what needed you before it looked", () => {
    const memory = { considered: new Set(), seeded: false };
    assert.deepEqual(
      takeNewNeeds(memory, followedNeeds([asking("permission")])),
      [],
    );
    assert.deepEqual(
      takeNewNeeds(memory, followedNeeds([asking("permission")])),
      [],
    );
    // The same session needing you again later is a new occurrence.
    const again = takeNewNeeds(
      memory,
      followedNeeds([asking("permission", AT + 60_000)]),
    );
    assert.equal(again.length, 1);
    assert.deepEqual(
      takeNewNeeds(memory, followedNeeds([asking("permission", AT + 60_000)])),
      [],
    );
  });
});
