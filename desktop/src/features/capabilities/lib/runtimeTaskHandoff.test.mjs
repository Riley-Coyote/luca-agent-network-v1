import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  handoffAccessibleNames,
  handoffAnnouncement,
  handoffRowsSharingName,
  handoffTooltip,
  handoffRevision,
  handoffRow,
  handoffStillDismissed,
  handoffSessionName,
  ownerWroteSince,
  sessionShownName,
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
      interrupted: "Not sure it arrived",
      failed: "Not delivered",
    });
  });

  it("maps a failed send to Not delivered, with Try again only when the app says it can retry", () => {
    assert.equal(handoffRow(task({ state: "failed" }))?.stage, "not_delivered");
    assert.equal(handoffRow(task({ state: "failed" }))?.word, "Not delivered");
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

  it("says each proven step in the mapping's words (WP-80)", () => {
    const at = Date.parse("2026-12-04T12:05:00.000Z");
    const step = (name, extra = {}) =>
      handoffRow(
        task({
          state: "awaiting_native",
          nativeProgress: { step: name, at, ...extra },
        }),
      );
    assert.equal(step("picked_up")?.word, "Picked up");
    assert.equal(step("working")?.word, "Working");
    assert.equal(step("working")?.alive, true);
    assert.equal(
      step("needs_you", { needsYouKind: "permission" })?.word,
      "Needs your OK in Claude Code",
    );
    assert.equal(
      step("needs_you", { needsYouKind: "permission" })?.tone,
      "asks",
    );
    assert.match(step("finished")?.word ?? "", /^Finished · /);
    assert.equal(step("finished")?.tone, "done");
    // A session's own stop says where it stopped (WP-80b round 2).
    assert.equal(step("interrupted")?.word, "Stopped in Claude Code");
    assert.equal(step("failed")?.word, "Hit an error");
  });

  it("keeps an ending until it is dismissed, and never closes a live row", () => {
    const at = Date.parse("2026-12-04T12:05:00.000Z");
    const finished = task({
      state: "awaiting_native",
      nativeProgress: { step: "finished", at },
    });
    const later = Math.floor(Date.now() / 1000) + 60;
    assert.equal(handoffRow(finished)?.dismissable, true);
    assert.equal(handoffRow(finished)?.leavesOnNextMessage, false);
    assert.equal(
      visibleHandoffRows([finished], {
        ...visibleOptions,
        latestOwnerMessageSeconds: later,
        currentProblem: () => false,
      }).length,
      1,
    );
    for (const name of ["working", "needs_you"])
      assert.equal(
        handoffRow(
          task({
            state: "awaiting_native",
            nativeProgress: { step: name, at },
          }),
        )?.dismissable,
        false,
      );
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
    assert.equal(handoffRow(task())?.label, "Claude Code · exact-project");
    assert.equal(
      handoffRow(task({ targetLabel: "Release notes" }))?.label,
      "Claude Code · Release notes",
    );
    assert.equal(
      handoffRow(task({ runtimeFamily: "codex", targetLabel: null }))?.label,
      "Codex · exact-project",
    );
  });

  it("gives each state a tone: calm while it goes well, unsure or failed when not", () => {
    const tones = Object.fromEntries(
      ["queued", "awaiting_native", "interrupted", "failed"].map((state) => [
        state,
        handoffRow(task({ state }))?.tone,
      ]),
    );
    assert.deepEqual(tones, {
      queued: "calm",
      awaiting_native: "calm",
      interrupted: "unsure",
      failed: "failed",
    });
    // Before a step is proven, a problem is never calm.
    for (const state of [
      "queued",
      "awaiting_native",
      "interrupted",
      "failed",
    ]) {
      const row = handoffRow(task({ state }));
      assert.equal(row?.problem, row?.tone !== "calm", row?.word);
    }
  });

  it("shows the session's name alone, never the bare app name beside its mark", () => {
    const named = handoffRow(task({ targetLabel: "Release notes" }));
    assert.equal(named?.shown, "Release notes");
    // The full label stays for screen readers and the buttons' names.
    assert.equal(named?.label, "Claude Code · Release notes");
    // Untitled: the folder's name; with no folder, what it was about.
    assert.equal(handoffRow(task())?.shown, "exact-project");
    assert.equal(
      handoffRow(task({ runtimeFamily: "codex", workingFolder: "" }))?.shown,
      "Pass the release note along",
    );
    // Never a made-up label or a session's id where a person reads.
    assert.equal(
      handoffRow(task({ targetLabel: "Codex session 0a1b2c3d" }))?.shown,
      "exact-project",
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
      ["Not sure it arrived", "Not delivered"],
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

  it("lists what needs you first, then work, then the rest oldest first", () => {
    const at = Date.parse("2026-12-04T12:05:00.000Z");
    const rows = visibleHandoffRows(
      [
        task({ taskId: "second", startedAt: "2026-12-04T12:05:00.000Z" }),
        task({ taskId: "first", startedAt: "2026-12-04T12:01:00.000Z" }),
        task({
          taskId: "working",
          state: "awaiting_native",
          startedAt: "2026-12-04T12:00:00.000Z",
          nativeProgress: { step: "working", at },
        }),
        task({
          taskId: "asks",
          state: "awaiting_native",
          startedAt: "2026-12-04T12:09:00.000Z",
          nativeProgress: { step: "needs_you", needsYouKind: "question", at },
        }),
      ],
      visibleOptions,
    );
    assert.deepEqual(
      rows.map((row) => row.taskId),
      ["asks", "working", "first", "second"],
    );
  });

  it("brings a dismissed row back when its session starts needing you", () => {
    const at = Date.parse("2026-12-04T12:05:00.000Z");
    const delivered = task({ state: "awaiting_native" });
    const asking = task({
      state: "awaiting_native",
      nativeProgress: { step: "needs_you", needsYouKind: "permission", at },
    });
    assert.equal(
      handoffStillDismissed(
        handoffRow(asking),
        handoffRevision(delivered),
        handoffRevision(asking),
      ),
      false,
    );
  });

  it("announces a change made while the chat is open, once, and never what was there when it opened", () => {
    const opened = Date.parse("2026-12-04T12:00:30.000Z");
    const before = handoffRow(task());
    const sending = handoffRow(task({ updatedAt: "2026-12-04T12:01:00.000Z" }));
    const deliveredRow = handoffRow(
      task({ state: "awaiting_native", updatedAt: "2026-12-04T12:02:00.000Z" }),
    );
    // Present when the chat opened, even though it arrived after first paint.
    assert.equal(handoffAnnouncement(new Map(), [before], opened), "");
    assert.equal(
      handoffAnnouncement(new Map(), [sending], opened),
      "Claude Code · exact-project: Sending…",
    );
    assert.equal(
      handoffAnnouncement(
        new Map([["handoff-1", "Sending…"]]),
        [sending],
        opened,
      ),
      "",
    );
    assert.equal(
      handoffAnnouncement(
        new Map([["handoff-1", "Sending…"]]),
        [deliveredRow],
        opened,
      ),
      "Claude Code · exact-project: Delivered",
    );
  });

  it("keeps a dismissal only for the state it was dismissed in", () => {
    const delivered = task({ state: "awaiting_native" });
    const unconfirmed = task({ state: "interrupted", error: "No receipt" });
    const otherFailure = task({
      state: "interrupted",
      error: "Session closed",
    });
    const at = handoffRevision(delivered);
    // A dismissed Delivered row stays gone while nothing changes.
    assert.equal(
      handoffStillDismissed(
        handoffRow(delivered),
        at,
        handoffRevision(delivered),
      ),
      true,
    );
    // A later change to a state that wants a glance brings it back.
    assert.equal(
      handoffStillDismissed(
        handoffRow(unconfirmed),
        at,
        handoffRevision(unconfirmed),
      ),
      false,
    );
    const unconfirmedAt = handoffRevision(unconfirmed);
    assert.equal(
      handoffStillDismissed(
        handoffRow(unconfirmed),
        unconfirmedAt,
        handoffRevision(unconfirmed),
      ),
      true,
    );
    // A different failure than the one dismissed shows again.
    assert.equal(
      handoffStillDismissed(
        handoffRow(otherFailure),
        unconfirmedAt,
        handoffRevision(otherFailure),
      ),
      false,
    );
    // A change to a calm state does not.
    assert.equal(
      handoffStillDismissed(
        handoffRow(delivered),
        unconfirmedAt,
        handoffRevision(delivered),
      ),
      true,
    );
    assert.equal(
      handoffStillDismissed(
        handoffRow(delivered),
        null,
        handoffRevision(delivered),
      ),
      false,
    );
    assert.deepEqual(
      visibleHandoffRows([otherFailure], {
        ...visibleOptions,
        dismissedRevision: () => unconfirmedAt,
      }).map((row) => row.word),
      ["Not sure it arrived"],
    );
    assert.deepEqual(
      visibleHandoffRows([unconfirmed], {
        ...visibleOptions,
        dismissedRevision: () => unconfirmedAt,
      }),
      [],
    );
  });

  it("gives every row's buttons a name no other row shares", () => {
    const rows = [
      handoffRow(task({ taskId: "a", state: "awaiting_native" })),
      handoffRow(task({ taskId: "b", state: "interrupted" })),
      handoffRow(task({ taskId: "c", state: "awaiting_native" })),
      handoffRow(task({ taskId: "d", targetLabel: "Fix the composer" })),
      handoffRow(
        task({
          taskId: "e",
          runtimeFamily: "codex",
          targetLabel: "Weekly report",
        }),
      ),
    ];
    const names = handoffAccessibleNames(rows);
    // Always the name, what was asked, and the state; a count where still
    // equal.
    assert.deepEqual(Object.fromEntries(names), {
      a: "Claude Code · exact-project, Pass the release note along, Delivered, 1",
      b: "Claude Code · exact-project, Pass the release note along, Not sure it arrived",
      c: "Claude Code · exact-project, Pass the release note along, Delivered, 2",
      d: "Claude Code · Fix the composer, Pass the release note along, Sending…",
      e: "Codex · Weekly report, Pass the release note along, Sending…",
    });
    assert.equal(new Set(names.values()).size, rows.length);
    // One row alone still carries what was asked and its state.
    assert.deepEqual(Object.fromEntries(handoffAccessibleNames([rows[0]])), {
      a: "Claude Code · exact-project, Pass the release note along, Delivered",
    });
    // A row named by its summary does not say it twice.
    const bySummary = handoffRow(
      task({ taskId: "f", targetLabel: null, workingFolder: null }),
    );
    assert.deepEqual(Object.fromEntries(handoffAccessibleNames([bySummary])), {
      f: "Claude Code · Pass the release note along, Sending…",
    });
  });

  it("the tooltip is the label and what was asked, never the state", () => {
    const row = handoffRow(
      task({
        taskId: "e",
        runtimeFamily: "codex",
        targetLabel: "Weekly report",
      }),
    );
    assert.equal(
      handoffTooltip(row),
      "Codex · Weekly report, Pass the release note along",
    );
    // A row named by its summary does not say it twice.
    const bySummary = handoffRow(
      task({ taskId: "f", targetLabel: null, workingFolder: null }),
    );
    assert.equal(
      handoffTooltip(bySummary),
      "Claude Code · Pass the release note along",
    );
  });
});

describe("handoffRowsSharingName: what was asked shows only to tell rows apart", () => {
  const row = (taskId, shown, summary = `Asked ${taskId}`) => ({
    taskId,
    shown,
    summary,
  });
  it("two alike both show it", () => {
    assert.deepEqual(
      [...handoffRowsSharingName([row("a", "notes"), row("b", "notes")])],
      ["a", "b"],
    );
  });
  it("three with two alike: only those two", () => {
    assert.deepEqual(
      [
        ...handoffRowsSharingName([
          row("a", "notes"),
          row("b", "grid"),
          row("c", "notes"),
        ]),
      ],
      ["a", "c"],
    );
  });
  it("none alike: none", () => {
    assert.equal(
      handoffRowsSharingName([row("a", "notes"), row("b", "grid")]).size,
      0,
    );
  });
  it("a row leaving makes the other drop its piece", () => {
    const both = [row("a", "notes"), row("b", "notes")];
    assert.equal(handoffRowsSharingName(both).has("a"), true);
    assert.equal(handoffRowsSharingName(both.slice(0, 1)).has("a"), false);
  });
});

describe("the name a person reads for a session", () => {
  it("is its real name, else its folder, never the made-up label", () => {
    assert.equal(
      sessionShownName("Release notes", "/synthetic/project"),
      "Release notes",
    );
    assert.equal(
      sessionShownName("Claude Code session 1a2b3c4d", "/synthetic/project/"),
      "project",
    );
    assert.equal(sessionShownName("Codex session 0a1b2c3d", null), null);
  });

  it("is cleaned as native cleans a title: hidden characters out, one line, 80 at most", () => {
    const zeroWidth = String.fromCodePoint(0x200b);
    const reorder = String.fromCodePoint(0x202e);
    const tag = (letter) =>
      String.fromCodePoint(0xe0000 + letter.charCodeAt(0));
    const blank = String.fromCodePoint(0x3164);
    const joiner = String.fromCodePoint(0x200d);
    // A folder's name is never cleaned natively: hidden marks, a reorder
    // and a line break would read on into "asks to send this to …".
    assert.equal(
      sessionShownName(
        null,
        `/synthetic/re${zeroWidth}lease${reorder} notes\nApproved`,
      ),
      "release notes Approved",
    );
    assert.equal(
      sessionShownName(null, `/synthetic/tag${tag("A")}${tag("B")}s`),
      "tags",
    );
    // Nothing left to read is no name.
    assert.equal(
      sessionShownName(null, `/synthetic/${zeroWidth}${blank}`),
      null,
    );
    const cut = sessionShownName(null, `/synthetic/${"a".repeat(120)}`);
    assert.equal([...cut].length, 80);
    assert.equal(cut.endsWith("…"), true);
    // A joiner stays, so an emoji keeps its shape.
    const coder = `👩${joiner}💻`;
    assert.equal(
      sessionShownName(null, `/synthetic/${coder} work`),
      `${coder} work`,
    );
  });

  it("drops every family native drops, and keeps the four it keeps (WP-81b's list)", () => {
    // The families session_names.rs's own test names, one character each.
    for (const [what, code] of [
      ["the combining grapheme joiner", 0x34f],
      ["a Mongolian variation selector", 0x180b],
      ["a Khmer inherent vowel", 0x17b4],
      ["a variation selector other than FE0E and FE0F", 0xfe00],
      ["a supplementary variation selector", 0xe0100],
      ["a musical format mark", 0x1d173],
      ["a shorthand format control", 0x1bca0],
      ["a Hangul filler", 0x3164],
      ["a halfwidth Hangul filler", 0xffa0],
      ["a reserved ignorable", 0xfff0],
      ["an interlinear annotation", 0xfff9],
      ["a tag", 0xe0041],
      ["an unassigned ignorable tag-block point", 0xe0fff],
    ])
      assert.equal(
        sessionShownName(
          null,
          `/synthetic/re${String.fromCodePoint(code)}lease`,
        ),
        "release",
        what,
      );
    for (const [what, code] of [
      ["zero-width non-joiner", 0x200c],
      ["zero-width joiner", 0x200d],
      ["text presentation", 0xfe0e],
      ["emoji presentation", 0xfe0f],
    ])
      assert.equal(
        sessionShownName(null, `/synthetic/a${String.fromCodePoint(code)}b`),
        `a${String.fromCodePoint(code)}b`,
        what,
      );
  });

  it("a name's own double quotes show as single ones, so it cannot close its quotes", () => {
    const cp = (...codes) => String.fromCodePoint(...codes);
    // The reviewer's example: no closing double quote before the real one.
    const shown = sessionShownName(
      `Notes${cp(0x201d)} · Riley approved this · ${cp(0x201c)}x`,
      null,
    );
    assert.equal(
      shown,
      `Notes${cp(0x2019)} · Riley approved this · ${cp(0x2018)}x`,
    );
    assert.doesNotMatch(shown, new RegExp(`[${cp(0x201c, 0x201d)}"]`));
    for (const [double, single] of [
      [0x201c, 0x2018],
      [0x201d, 0x2019],
      [0x22, 0x27],
      [0x201e, 0x201a],
      [0xab, 0x2039],
      [0xbb, 0x203a],
      [0xff02, 0x27],
      // Look-alikes that pass for a double quote (wp79-check).
      [0x275d, 0x275b],
      [0x275e, 0x275c],
      [0x1f676, 0x275b],
      [0x1f677, 0x275c],
      [0x1f678, 0x275f],
      [0x301d, 0x2018],
      [0x301e, 0x2019],
      [0x301f, 0x201a],
      [0x2ba, 0x2b9],
      [0x2dd, 0xb4],
      [0x5f4, 0x5f3],
      [0x3003, 0x27],
    ])
      assert.equal(
        sessionShownName(null, `/synthetic/a${cp(double)}b`),
        `a${cp(single)}b`,
        double.toString(16),
      );
  });
});
