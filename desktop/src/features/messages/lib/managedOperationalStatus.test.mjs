import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_MANAGED_ACTIVITY_STEPS,
  activityBareDomain,
  dedupeManagedOperationalStatuses,
  managedActivityRunSummary,
  managedActivityStepDetail,
  managedActivityStepIsMono,
  managedActivityStepLabel,
  managedElapsedReadout,
  managedHandoffTargetName,
  managedOperationalCopy,
  managedPermissionOutcomeCopy,
  mergeManagedActivityStep,
  parseManagedActivityStep,
  readableActivityLabel,
  sanitizedAttachmentFailure,
  settleManagedActivitySteps,
  truncateActivityPathFront,
} from "./managedOperationalStatus.ts";

function step(overrides = {}) {
  return {
    count: null,
    detail: null,
    kind: "other",
    label: "Working",
    status: "active",
    step: 1,
    ...overrides,
  };
}

describe("managed operational presentation", () => {
  it("says only what the desktop checked when the model can't be reached", () => {
    const claude = { provider: "Claude" };
    for (const phase of ["thinking", "working", "writing"]) {
      assert.deepEqual(managedOperationalCopy(phase, null, null, claude), {
        label: "Can’t reach Claude · Still trying",
        tone: "attention",
      });
      assert.equal(managedOperationalCopy(phase, null, null, null), null);
    }
    assert.deepEqual(
      managedOperationalCopy("thinking", null, null, { provider: null }),
      { label: "Can’t reach the model · Still trying", tone: "attention" },
    );
    assert.deepEqual(
      managedOperationalCopy("failed", "runtime", null, claude),
      {
        label: "Couldn’t reach Claude · Check your connection",
        tone: "attention",
      },
    );
    // Everything else keeps its own words.
    assert.equal(
      managedOperationalCopy("finalizing", null, null, claude).label,
      "Finalizing response",
    );
    assert.equal(
      managedOperationalCopy("stopped", null, null, claude).label,
      "Stopped · Response may be incomplete",
    );
    assert.equal(
      managedOperationalCopy("needs_attention", "unavailable", null, claude)
        .label,
      "Resident unavailable · Check its setup",
    );
  });

  it("maps typed failures without protocol terminology", () => {
    assert.deepEqual(managedOperationalCopy("failed", "runtime"), {
      label: "Resident stopped unexpectedly",
      tone: "attention",
    });
    assert.equal(
      managedOperationalCopy("failed", "publication").label,
      "Response couldn’t be published",
    );
    assert.equal(
      managedOperationalCopy("failed", "publication", "Luca").label,
      "Couldn’t reach Luca",
    );
    assert.equal(
      managedOperationalCopy("finalizing", null).label,
      "Finalizing response",
    );
    assert.equal(
      managedOperationalCopy("needs_attention", null).label,
      "No response arrived",
    );
  });

  it("says a turn that ran out stopped waiting, not that it broke", () => {
    const ranOut = {
      label: "Stopped waiting · No answer in time",
      tone: "quiet",
    };
    for (const phase of ["failed", "needs_attention"]) {
      for (const failure of ["runtime", "publication", "unavailable", null]) {
        assert.deepEqual(
          managedOperationalCopy(phase, failure, null, null, true),
          ranOut,
        );
      }
    }
    assert.deepEqual(
      managedOperationalCopy(
        "failed",
        "runtime",
        null,
        { provider: "Claude" },
        true,
      ),
      ranOut,
    );
    // Only an ending can have stopped waiting; a turn that really failed
    // keeps its own words.
    assert.equal(
      managedOperationalCopy("thinking", null, null, null, true),
      null,
    );
    assert.equal(
      managedOperationalCopy("stopped", null, null, null, true).label,
      "Stopped · Response may be incomplete",
    );
    assert.equal(
      managedOperationalCopy("failed", "runtime").label,
      "Resident stopped unexpectedly",
    );
  });

  it("extracts only the body-free A2A handoff name", () => {
    assert.equal(
      managedHandoffTargetName("@Luca, can you check this?"),
      "Luca",
    );
    assert.equal(
      managedHandoffTargetName("email@example.com is not a mention"),
      null,
    );
    assert.equal(managedHandoffTargetName("No handoff here"), null);
  });

  it("states the outcome and never names the control beside it", () => {
    for (const failure of ["runtime", "publication", "unavailable", null]) {
      const copy = managedOperationalCopy("failed", failure);
      assert.ok(copy, `expected copy for ${failure}`);
      // Every one of these renders next to a real Retry button. A sentence
      // that ends in the button's own name reads as a control that does not
      // work — the defect this rule exists to stop coming back.
      assert.doesNotMatch(
        copy.label,
        /retry/i,
        `"${copy.label}" repeats the Retry control in prose`,
      );
    }
  });

  it("dedupes only body-free restart interruptions", () => {
    assert.deepEqual(
      dedupeManagedOperationalStatuses([
        { dispatchReceiptId: "one", status: "interrupted_after_restart" },
        { dispatchReceiptId: "one", status: "interrupted_after_restart" },
        { dispatchReceiptId: "two", status: "interrupted_after_restart" },
      ]),
      [
        { dispatchReceiptId: "one", status: "interrupted_after_restart" },
        { dispatchReceiptId: "two", status: "interrupted_after_restart" },
      ],
    );
  });

  it("keeps permission and attachment feedback safe and concise", () => {
    assert.equal(
      managedPermissionOutcomeCopy("session_replaced"),
      "Permission request closed when the resident restarted",
    );
    const attachment = sanitizedAttachmentFailure();
    assert.match(attachment, /keep typing/);
    assert.doesNotMatch(attachment, /path|stack|token|credential|relay/i);
  });
});

describe("rich activity", () => {
  it("parses a well-formed activity object", () => {
    assert.deepEqual(
      parseManagedActivityStep(
        {
          count: 8,
          detail: "nodejs.org",
          kind: "web",
          label: "Searching the web",
          status: "done",
          step: 2,
        },
        99,
        "Thinking",
      ),
      {
        count: 8,
        detail: "nodejs.org",
        kind: "web",
        label: "Searching the web",
        status: "done",
        step: 2,
      },
    );
  });

  it("degrades defensively rather than dropping the turn", () => {
    const unknown = parseManagedActivityStep(
      { kind: "telepathy", label: "Doing a thing", status: "vibing" },
      3,
      "Working",
    );
    assert.equal(unknown.kind, "other");
    assert.equal(unknown.status, "active");
    assert.equal(
      unknown.step,
      3,
      "a frame with no ordinal falls back to arrival",
    );

    const unlabelled = parseManagedActivityStep({ kind: "file" }, 1, "Working");
    assert.equal(
      unlabelled.label,
      "Working",
      "a missing label falls back to the phase word",
    );

    assert.equal(parseManagedActivityStep(undefined, 1, "Working"), null);
    assert.equal(parseManagedActivityStep({}, 1, ""), null);
    assert.equal(
      parseManagedActivityStep({ label: "   " }, 1, ""),
      null,
      "whitespace is not a label",
    );
    assert.equal(
      parseManagedActivityStep({ label: "x", count: -4 }, 1, "").count,
      null,
    );
    assert.equal(
      parseManagedActivityStep({ label: "x", step: 0 }, 7, "").step,
      7,
    );
  });

  it("bounds untrusted text so one frame cannot flood the shelf", () => {
    const parsed = parseManagedActivityStep(
      { detail: "d".repeat(900), label: "l".repeat(900) },
      1,
      "",
    );
    assert.ok(parsed.label.length <= 160);
    assert.ok(parsed.detail.length <= 512);
    assert.ok(parsed.label.endsWith("…"));
  });

  it("refuses text that could rewrite the line beside it", () => {
    assert.equal(
      parseManagedActivityStep(
        { kind: "file", label: "Reading\u202egnp.txt" },
        1,
        "",
      ),
      null,
      "a bidirectional override must not reach the shelf",
    );
    assert.equal(
      parseManagedActivityStep(
        { kind: "file", label: "Reading\nsecrets" },
        1,
        "",
      ),
      null,
    );
    const droppedDetail = parseManagedActivityStep(
      { kind: "file", label: "Reading a file", detail: "safe\u0007path" },
      1,
      "",
    );
    assert.equal(
      droppedDetail.detail,
      null,
      "an unsafe detail is dropped without taking the line with it",
    );
  });

  it("updates a repeated ordinal in place and never reorders", () => {
    const first = mergeManagedActivityStep([], step({ step: 1 }));
    const second = mergeManagedActivityStep(
      first,
      step({ label: "Reading", step: 2 }),
    );
    const settledFirst = mergeManagedActivityStep(
      second,
      step({ status: "done", step: 1 }),
    );
    assert.deepEqual(
      settledFirst.map((entry) => [entry.step, entry.status]),
      [
        [1, "done"],
        [2, "active"],
      ],
    );
    assert.equal(
      mergeManagedActivityStep(settledFirst, step({ status: "done", step: 1 })),
      settledFirst,
      "an unchanged step keeps the array identity",
    );

    const late = mergeManagedActivityStep(
      settledFirst,
      step({ label: "Late", step: 0.5 * 3 }),
    );
    assert.deepEqual(
      late.map((entry) => entry.step),
      [1, 1.5, 2],
      "a new ordinal lands at its numeric place",
    );
  });

  it("refuses to grow without bound", () => {
    let steps = [];
    for (let index = 1; index <= MAX_MANAGED_ACTIVITY_STEPS + 5; index += 1) {
      steps = mergeManagedActivityStep(steps, step({ step: index }));
    }
    assert.equal(steps.length, MAX_MANAGED_ACTIVITY_STEPS);
  });

  it("settles only on the successful end of a run", () => {
    const running = [step({ step: 1, status: "done" }), step({ step: 2 })];
    assert.deepEqual(
      settleManagedActivitySteps(running).map((entry) => entry.status),
      ["done", "done"],
    );
    const finished = [step({ step: 1, status: "failed" })];
    assert.equal(settleManagedActivitySteps(finished), finished);
  });

  it("reads present tense while live and past tense once done", () => {
    assert.equal(
      managedActivityStepLabel(step({ label: "Searching the web" })),
      "Searching the web",
    );
    assert.equal(
      managedActivityStepLabel(
        step({
          count: 8,
          kind: "web",
          label: "Searching the web",
          status: "done",
        }),
      ),
      "Searched the web — 8 results",
    );
    assert.equal(
      managedActivityStepLabel(
        step({
          count: 1,
          kind: "file",
          label: "Reading files",
          status: "done",
        }),
      ),
      "Read files — 1 file",
    );
    assert.equal(
      managedActivityStepLabel(
        step({
          count: 3,
          kind: "command",
          label: "Running pnpm test",
          status: "done",
        }),
      ),
      "Ran pnpm test — 3",
      "an unnamed unit is never invented",
    );
    assert.equal(
      managedActivityStepLabel(
        step({ label: "Consulting the oracle", status: "done" }),
      ),
      "Consulting the oracle",
      "an unrecognised verb is left verbatim rather than guessed at",
    );
    assert.equal(
      managedActivityStepLabel(
        step({ label: "Running build", status: "failed" }),
      ),
      "Ran build — failed",
    );
  });

  it("keeps restored tool identifiers out of live and settled activity", () => {
    for (const [raw, live, done] of [
      ["mcp__buzz__todo", "Updating the plan", "Updated the plan"],
      ["ToolSearch", "Finding the right tool", "Found the right tool"],
      [
        "mcp__luca-repositories__list_resident_runtimes",
        "Checking available agents",
        "Checked available agents",
      ],
      [
        "mcp__luca-repositories__propose_runtime_task",
        "Preparing a delegated task",
        "Prepared a delegated task",
      ],
      ["mcp__unknown__opaque", "Using a tool", "Used a tool"],
    ]) {
      assert.equal(readableActivityLabel(raw), live);
      assert.equal(managedActivityStepLabel(step({ label: raw })), live);
      assert.equal(
        managedActivityStepLabel(step({ label: raw, status: "done" })),
        done,
      );
      assert.equal(
        managedActivityStepLabel(step({ label: raw, status: "failed" })),
        `${done} — failed`,
      );
    }
    assert.equal(readableActivityLabel("Reading the poem"), "Reading the poem");
  });

  it("shows the bare domain and keeps the filename", () => {
    assert.equal(
      activityBareDomain("https://user:pw@www.Nodejs.org:8443/docs/api?q=1#x"),
      "nodejs.org",
    );
    assert.equal(activityBareDomain("nodejs.org"), "nodejs.org");
    assert.equal(
      truncateActivityPathFront(
        "desktop/src/features/messages/MessageRow.tsx",
        36,
      ),
      "…/features/messages/MessageRow.tsx",
    );
    assert.equal(truncateActivityPathFront("short.ts", 36), "short.ts");
    assert.match(
      truncateActivityPathFront(`${"x".repeat(80)}.tsx`, 20),
      /^…x+\.tsx$/,
    );
  });

  it("routes only objects to the mono face", () => {
    assert.equal(managedActivityStepIsMono("file"), true);
    assert.equal(managedActivityStepIsMono("command"), true);
    assert.equal(managedActivityStepIsMono("web"), false);
    assert.equal(managedActivityStepIsMono("thinking"), false);
    assert.equal(
      managedActivityStepDetail(
        step({ detail: "https://a.example.com/x", kind: "web" }),
      ),
      "a.example.com",
    );
    assert.equal(managedActivityStepDetail(step({ detail: null })), null);
  });

  it("collapses a finished run to one persistent summary", () => {
    assert.equal(managedActivityRunSummary([]), null);
    assert.equal(
      managedActivityRunSummary([step()]),
      null,
      "nothing has settled yet",
    );
    assert.equal(
      managedActivityRunSummary([
        step({
          count: 8,
          kind: "web",
          label: "Searching the web",
          status: "done",
        }),
      ]),
      "Searched the web — 8 results",
    );
    assert.equal(
      managedActivityRunSummary([
        step({ status: "done", step: 1 }),
        step({ status: "done", step: 2 }),
        step({ status: "failed", step: 3 }),
      ]),
      "2 steps · 1 failed",
    );
  });

  it("shows only meaningful whole-unit work durations", () => {
    assert.equal(managedElapsedReadout(0), null);
    assert.equal(managedElapsedReadout(-500), null);
    assert.equal(managedElapsedReadout(59_999), null);
    assert.equal(managedElapsedReadout(60_000), "1m");
    assert.equal(managedElapsedReadout(119_999), "1m");
    assert.equal(managedElapsedReadout(240_000), "4m");
    assert.equal(managedElapsedReadout(3_600_000), "1h");
    assert.equal(managedElapsedReadout(4_320_000), "1h 12m");
  });

  // Join follow-up: one rule in the one formatter. Minutes under an hour,
  // hours and minutes from an hour, whole hours from ten.
  it("reads hours from an hour and whole hours from ten", () => {
    const minutes = (count) => count * 60_000;
    assert.equal(managedElapsedReadout(minutes(59)), "59m");
    assert.equal(managedElapsedReadout(minutes(60)), "1h");
    assert.equal(managedElapsedReadout(minutes(61)), "1h 1m");
    assert.equal(managedElapsedReadout(minutes(185)), "3h 5m");
    assert.equal(managedElapsedReadout(minutes(599)), "9h 59m");
    assert.equal(managedElapsedReadout(minutes(600)), "10h");
    assert.equal(managedElapsedReadout(minutes(722)), "12h");
    assert.equal(managedElapsedReadout(minutes(722) + 59_999), "12h");
  });

  it("says seconds below a minute only for a clock or a heading", () => {
    assert.equal(managedElapsedReadout(42_000), null);
    assert.equal(managedElapsedReadout(42_999, true), "42s");
    assert.equal(managedElapsedReadout(0, true), "0s");
    assert.equal(managedElapsedReadout(-500, true), "0s");
    assert.equal(managedElapsedReadout(59_999, true), "59s");
    // From a minute the clock and the heading read like everything else.
    assert.equal(managedElapsedReadout(499_000, true), "8m");
    assert.equal(managedElapsedReadout(722 * 60_000, true), "12h");
  });
});
