import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ResidentActivityTrace,
  shouldSettleActivityTrace,
} from "./ResidentActivityTrace.tsx";

const startedAt = 1_800_000_000_000;
const entry = (id, sequence, kind, text, roomText) => ({
  id,
  sequence,
  kind,
  text,
  roomText,
  status: "done",
});
const firstActivity = entry(
  "read",
  1,
  "activity",
  "Reading private-notes.md",
  "Reading a file",
);
const firstNarration = entry(
  "narration-one",
  2,
  "narration",
  "I am checking the first section.",
  "I am checking the first section.",
);
const latestActivity = entry(
  "search",
  3,
  "activity",
  "Searching private-notes.md",
  "Searching files",
);
const latestNarration = entry(
  "narration-two",
  4,
  "narration",
  "I found the section to update.",
  "I found the section to update.",
);

function trace(overrides = {}) {
  return {
    conversationId: "test-conversation",
    residentPubkey: "test-resident",
    dispatchReceiptId: "test-dispatch",
    turnId: "test-turn",
    finalMessageId: null,
    startedAt,
    endedAt: startedAt + 499_000,
    status: "completed",
    // Storage order is deliberately different from turn sequence.
    entries: [latestNarration, firstActivity, latestActivity, firstNarration],
    truncated: false,
    ...overrides,
  };
}

function render(traceOverrides = {}, props = {}) {
  return renderToStaticMarkup(
    React.createElement(ResidentActivityTrace, {
      trace: trace(traceOverrides),
      residentName: "Luca",
      privateConversation: true,
      ...props,
    }),
  );
}

test("restored activity is readable without rewriting authored narration", () => {
  const markup = render({
    entries: [
      entry("tool", 1, "activity", "mcp__buzz__todo", "Using a tool"),
      entry(
        "prose",
        2,
        "narration",
        "The example identifier is mcp__buzz__todo.",
        "Work update",
      ),
    ],
  });
  assert.match(markup, /Updating the plan/);
  assert.match(markup, /The example identifier is mcp__buzz__todo\./);
  assert.equal((markup.match(/mcp__buzz__todo/g) ?? []).length, 1);
  const room = render(
    {
      entries: [
        entry("tool", 1, "activity", "mcp__buzz__todo", "Using a tool"),
      ],
    },
    { privateConversation: false },
  );
  assert.doesNotMatch(room, /mcp__|Updating the plan/);
});

test("planning and tool discovery do not pretend to be file or repository work", () => {
  for (const [raw, readable] of [
    ["mcp__buzz__todo", "Updating the plan"],
    ["ToolSearch", "Finding the right tool"],
  ]) {
    const live = render({
      status: "working",
      endedAt: null,
      entries: [
        {
          ...entry("tool", 1, "activity", raw, "Using a tool"),
          status: "active",
        },
      ],
    });
    assert.match(live, new RegExp(`data-activity-status[^>]*>.*?${readable}`));
    assert.doesNotMatch(
      live,
      /Editing a file|Searching the code|Exploring the repository/,
    );
  }
});

test("real plans keep explicit states and fold into one work disclosure", () => {
  const plan = {
    steps: [
      { content: "Read private-notes.md", status: "completed" },
      { content: "Update the example", status: "in_progress" },
      { content: "Verify the result", status: "pending" },
    ],
  };
  const live = render({ plan, status: "working", endedAt: null });
  assert.match(live, /data-plan-status="pending"/);
  assert.match(live, /Read private-notes.md/);
  const completed = render({ plan });
  assert.match(completed, /1 of 3 plan steps completed/);
  assert.equal((completed.match(/<details/g) ?? []).length, 1);
  assert.match(completed, /data-plan-status="in_progress"/);
  const room = render({ plan }, { privateConversation: false });
  assert.doesNotMatch(room, /private-notes.md/);
  assert.match(room, /Step 1/);
});

test("the working row is one plain phrase, and nothing else", () => {
  const html = render({ status: "working", endedAt: null });
  // The step, said plainly. Not the runtime's own words, not its narration.
  assert.match(html, /Searching the code/);
  assert.doesNotMatch(html, /private-notes\.md/);
  assert.doesNotMatch(html, /I found the section to update\./);
  assert.doesNotMatch(html, /I am checking the first section\./);
  assert.equal((html.match(/data-activity-status=/g) ?? []).length, 1);
  // No narration line, and no expanded record while the turn is working.
  assert.equal((html.match(/data-activity-narration=/g) ?? []).length, 0);
  assert.doesNotMatch(html, /data-activity-trace-list|<ol/);
  assert.match(html, /data-activity-phrase="settled"/);
  assert.match(html, /data-activity-stop="true"/);
  assert.match(html, /aria-label="Stop Luca"/);
  assert.doesNotMatch(html, /<details|data-activity-name/);
  assert.equal((html.match(/<canvas/g) ?? []).length, 1);
});

test("the phrase names the object for the owner and follows the open step", () => {
  const reading = render({
    status: "working",
    endedAt: null,
    entries: [firstActivity],
  });
  assert.match(reading, /Reading private-notes\.md/);
  // A finished step yields to the reply once its words start arriving.
  const writing = render(
    { status: "working", endedAt: null },
    { streaming: true },
  );
  assert.match(
    writing,
    /<span class="resident-activity-status-text">Writing<\/span>/,
  );
  const open = render(
    {
      status: "working",
      endedAt: null,
      entries: [{ ...latestActivity, status: "active" }],
    },
    { streaming: true },
  );
  assert.match(open, /Searching the code/);
});

test("the settled disclosure starts closed, counts tools only and preserves event order", () => {
  const html = render();
  assert.match(html, /Luca worked for 8m · 2 steps/);
  assert.match(html, /<details class="resident-activity-disclosure">/);
  assert.doesNotMatch(html, /<details[^>]*\bopen(?:=|\s|>)/);
  assert.match(html, /<summary[^>]*data-activity-trace-summary/);
  assert.match(html, /<ol[^>]*aria-label="Luca&#x27;s work record"/);
  const phrases = [
    "Reading private-notes.md",
    "I am checking the first section.",
    "Searching private-notes.md",
    "I found the section to update.",
  ];
  const positions = phrases.map((phrase) => html.indexOf(phrase));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(
    positions,
    [...positions].sort((a, b) => a - b),
  );
  assert.doesNotMatch(
    html,
    /data-activity-elapsed|data-activity-stop|buzz-shimmer/,
  );
  assert.equal((html.match(/data-activity-kind="activity"/g) ?? []).length, 2);
  assert.equal((html.match(/data-activity-kind="narration"/g) ?? []).length, 2);
});

test("shared conversations use the room projection in both live and durable records", () => {
  // Live, the room gets the plain phrase with the object dropped entirely.
  const live = render({ status: "working" }, { privateConversation: false });
  assert.match(live, /Searching the code/);
  assert.doesNotMatch(live, /private-notes\.md/);
  const roomRead = render(
    { status: "working", entries: [firstActivity] },
    { privateConversation: false },
  );
  assert.match(roomRead, /Reading a file/);
  assert.doesNotMatch(roomRead, /private-notes\.md/);
  // The durable record keeps the native room projection verbatim.
  const settled = render(
    { status: "completed" },
    { privateConversation: false },
  );
  assert.match(settled, /Searching files/);
  assert.doesNotMatch(settled, /private-notes\.md/);
  const missingProjection = render(
    {
      entries: [
        { ...firstActivity, roomText: "" },
        { ...firstNarration, text: "Private narration", roomText: "" },
      ],
    },
    { privateConversation: false },
  );
  assert.doesNotMatch(missingProjection, /private-notes|Private narration/);
});

test("unexpected thought records cannot become narration or enter the disclosure", () => {
  const entries = [
    firstActivity,
    entry("unexpected", 10, "thought", "PRIVATE THOUGHT", "PRIVATE THOUGHT"),
  ];
  for (const status of ["working", "completed"]) {
    const html = render({ status, entries });
    assert.doesNotMatch(html, /PRIVATE THOUGHT/);
    if (status === "completed") assert.match(html, /· 1 step/);
  }
});

test("cancelled, failed and interrupted records report their actual outcomes", () => {
  const summaries = {
    cancelled: "Luca stopped after 8m · 2 steps",
    failed: "Luca&#x27;s work failed after 8m · 2 steps",
    interrupted: "Luca&#x27;s work was interrupted after 8m · 2 steps",
  };
  for (const [status, expected] of Object.entries(summaries)) {
    const html = render({ status });
    assert.ok(html.includes(expected));
    assert.doesNotMatch(
      html,
      /Luca worked for|data-activity-stop|buzz-shimmer/,
    );
  }
  const failedStep = render({
    entries: [{ ...firstActivity, status: "failed" }],
  });
  assert.match(failedStep, /Reading private-notes\.md · failed/);
});

test("identity is opt-in and preserves the caller's profile control beside the activity indicator", () => {
  const html = render(
    { status: "working" },
    {
      showIdentity: true,
      identityNode: React.createElement("button", { type: "button" }, "Sol"),
      residentName: "Sol",
      onStop: () => {},
    },
  );
  assert.match(
    html,
    /data-activity-name="true"><button type="button">Sol<\/button>/,
  );
  assert.match(html, /aria-label="Stop Sol"/);
  assert.doesNotMatch(html, /data-identity|disabled=""/);
  const stopping = render({ status: "working" }, { stopping: true });
  assert.match(stopping, /disabled="" aria-label="Stopping Luca">Stopping/);
});

test("incomplete records disclose the retained lower bound and do not invent timing", () => {
  const html = render({ truncated: true, endedAt: null });
  assert.match(html, /Luca worked · 2\+ steps/);
  assert.match(html, /Earlier activity is no longer retained in this record\./);
  assert.doesNotMatch(html, /worked for|0s/);
});

test("a turn with no activity shows Thinking without an empty narration row", () => {
  const html = render({ status: "working", endedAt: null, entries: [] });
  assert.match(html, /Thinking/);
  assert.doesNotMatch(html, /data-activity-narration/);
  assert.equal((html.match(/<canvas/g) ?? []).length, 1);
  assert.match(html, /data-activity-stop="true"/);
});

test("only a mounted live dispatch gets the terminal settle", () => {
  const live = trace({ status: "working", endedAt: null });
  assert.equal(shouldSettleActivityTrace(null, trace()), false);
  for (const status of ["completed", "cancelled", "failed", "interrupted"]) {
    assert.equal(shouldSettleActivityTrace(live, trace({ status })), true);
  }
  assert.equal(shouldSettleActivityTrace(live, live), false);
  assert.equal(
    shouldSettleActivityTrace(
      live,
      trace({ dispatchReceiptId: "another-dispatch" }),
    ),
    false,
  );
  assert.equal(
    shouldSettleActivityTrace(
      live,
      trace({ residentPubkey: "another-resident" }),
    ),
    false,
  );
  assert.equal(
    shouldSettleActivityTrace(live, trace({ conversationId: "another-room" })),
    false,
  );
  assert.doesNotMatch(render(), /data-activity-settling="true"/);
});

// WP-82: a question or approval nobody answered in time was not declined.
test("a card that ran out reads No answer in time and nothing more", () => {
  const ranOut = {
    ...entry(
      "permission-ran-out",
      5,
      "permission",
      "No answer in time",
      "No answer in time",
    ),
    status: "failed",
  };
  const refused = {
    ...entry(
      "permission-refused",
      6,
      "permission",
      "You said no: git push",
      "Declined a command",
    ),
    status: "failed",
  };
  for (const privateConversation of [true, false]) {
    const html = render(
      { entries: [firstActivity, ranOut, refused] },
      { privateConversation },
    );
    assert.match(html, /No answer in time<\/li>/);
    assert.doesNotMatch(html, /No answer in time ·/);
    // Every other refused line keeps its words.
    assert.match(
      html,
      privateConversation
        ? /You said no: git push · declined/
        : /Declined a command · declined/,
    );
  }
});

// Join follow-up: a turn that ended because nobody answered in time stopped
// waiting; its work did not fail. Twelve hours and two minutes reads "12h".
test("a turn that ran out stopped waiting, and a turn that really failed still failed", () => {
  const ranOutLine = {
    ...entry(
      "permission-ran-out",
      5,
      "permission",
      "No answer in time",
      "No answer in time",
    ),
    status: "failed",
  };
  const twelveHours = { endedAt: startedAt + 722 * 60_000, status: "failed" };
  for (const privateConversation of [true, false]) {
    const ranOut = render(
      { ...twelveHours, entries: [ranOutLine, firstActivity] },
      { privateConversation },
    );
    assert.ok(ranOut.includes("Luca stopped waiting after 12h · 1 step"));
    assert.doesNotMatch(ranOut, /failed after|work failed|722m/);

    const failed = render(
      { ...twelveHours, entries: [firstActivity] },
      { privateConversation },
    );
    assert.ok(failed.includes("Luca&#x27;s work failed after 12h · 1 step"));
    assert.doesNotMatch(failed, /stopped waiting/);

    // A card ran out earlier, the turn went on, then failed on its own.
    const failedLater = render(
      {
        ...twelveHours,
        entries: [
          ranOutLine,
          { ...latestActivity, sequence: 6, status: "failed" },
        ],
      },
      { privateConversation },
    );
    assert.ok(failedLater.includes("Luca&#x27;s work failed after 12h"));
    assert.doesNotMatch(failedLater, /stopped waiting/);
  }
  // Only a failed turn can have stopped waiting: a stop is still a stop.
  const stopped = render({ status: "cancelled", entries: [ranOutLine] });
  assert.ok(stopped.includes("Luca stopped after 8m"));
  assert.doesNotMatch(stopped, /stopped waiting/);
});

// The host numbers a ran-out line with the last sequence it received, so it
// can tie the step before it. The line that ended the turn is drawn last and
// the heading still says it stopped waiting, however the list is stored.
test("a ran-out line that ties the step before it is drawn after it", () => {
  const step = entry(
    "tied-step",
    5,
    "activity",
    "Running tests",
    "Running tests",
  );
  const ranOutLine = {
    ...entry(
      "permission-ran-out",
      5,
      "permission",
      "No answer in time",
      "No answer in time",
    ),
    status: "failed",
  };
  for (const entries of [
    [step, ranOutLine],
    [ranOutLine, step],
  ]) {
    const html = render({ status: "failed", entries });
    assert.ok(html.includes("Luca stopped waiting after 8m · 1 step"));
    const list = html.slice(html.indexOf("<ol"));
    assert.ok(
      list.indexOf("Running tests") < list.indexOf("No answer in time"),
      "the ran-out line is drawn after the step it ties",
    );
  }
});

test("a permission decision joins the record with its own mark and never becomes the phrase", () => {
  const allowed = entry(
    "permission-1",
    5,
    "permission",
    "You allowed once: git status",
    "Allowed a command",
  );
  const declined = {
    ...entry(
      "permission-2",
      6,
      "permission",
      "You said no: git push",
      "Declined a command",
    ),
    status: "failed",
  };
  const html = render({ entries: [firstActivity, allowed, declined] });
  assert.equal(
    (html.match(/data-activity-kind="permission"/g) ?? []).length,
    2,
  );
  assert.match(html, /You allowed once: git status/);
  assert.match(html, /You said no: git push · declined/);
  assert.doesNotMatch(html, /You said no: git push · failed/);
  assert.equal((html.match(/resident-activity-record-mark/g) ?? []).length, 2);
  // Decisions are not steps: the count and the live phrase both ignore them.
  assert.match(html, /· 1 step/);
  const live = render({
    status: "working",
    endedAt: null,
    entries: [firstActivity, allowed],
  });
  assert.match(live, /Reading private-notes\.md/);
  assert.doesNotMatch(live, /You allowed once/);
});
