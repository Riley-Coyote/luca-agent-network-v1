import assert from "node:assert/strict";
import test from "node:test";
import {
  activityTraceLookupForMessage,
  activityTraceRanOut,
  companionControlReceiptText,
  projectActivityTraceMessages,
  provisionalReplyAfterNarration,
} from "./activityTraceProjection.ts";
import { projectFocusedThreadTimeline } from "../lib/focusedThreadProjection.ts";
const resident = "a".repeat(64);
const trace = (fields = {}) => ({
  conversationId: "room",
  residentPubkey: resident,
  dispatchReceiptId: "receipt",
  turnId: "turn",
  finalMessageId: null,
  anchorMessageId: "head",
  startedAt: 2000,
  endedAt: 3000,
  status: "cancelled",
  entries: [],
  truncated: false,
  ...fields,
});
const message = (id, fields = {}) => ({
  id,
  createdAt: 1,
  author: "Riley",
  body: "Hello",
  time: "",
  depth: 0,
  pubkey: "owner",
  ...fields,
});
test("only fixed successful host control receipts become local acknowledgments", () => {
  const control = trace({
    dispatchReceiptId: "companion-control:test",
    status: "completed",
    entries: [
      {
        kind: "companion_control",
        status: "done",
        text: "Awareness paused.",
        roomText: "Awareness paused.",
      },
    ],
  });
  assert.equal(companionControlReceiptText(control), "Awareness paused.");
  const rows = projectActivityTraceMessages("room", [], [control, control]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, "Companion settings: Awareness paused.");
  assert.equal(rows[0].signerPubkey, undefined);
  assert.equal(rows[0].managedPresentation, undefined);
  for (const invalid of [
    { status: "failed" },
    { dispatchReceiptId: "ordinary-turn" },
    { finalMessageId: "signed" },
    { truncated: true },
    { endedAt: null },
    { entries: [{ ...control.entries[0], text: "REVOKED_SOURCE_SENTINEL" }] },
    { entries: [{ ...control.entries[0], kind: "narration" }] },
    { entries: [{ ...control.entries[0], status: "failed" }] },
  ])
    assert.equal(companionControlReceiptText({ ...control, ...invalid }), null);
  assert.equal(
    projectActivityTraceMessages("elsewhere", [], [control]).length,
    0,
  );
});
test("restores stopped work in time order without repeating represented or other-scope turns", () => {
  const head = message("head");
  const result = projectActivityTraceMessages(
    "room",
    [head, message("later", { createdAt: 4 })],
    [
      trace(),
      trace(),
      trace({ conversationId: "elsewhere" }),
      trace({ dispatchReceiptId: "published", finalMessageId: "signed" }),
      trace({ dispatchReceiptId: "thread", responseSurface: "thread" }),
    ],
  );
  assert.deepEqual(
    result.map((x) => x.id),
    ["head", `activity:${resident}:receipt`, "later"],
  );
  assert.equal(result[1].body, "");
  assert.equal(result[1].signerPubkey, undefined);
  assert.equal(
    projectActivityTraceMessages("room", result, [trace()]).length,
    3,
  );
});
test("exact managed receipt follows live pending row without replacing signed-final identity", () => {
  const live = message(`pending-reply:${resident}`, {
    pubkey: resident,
    isAgent: true,
    activityTraceReceiptId: "receipt",
  });
  assert.equal(
    projectActivityTraceMessages("room", [live], [trace({ status: "working" })])
      .length,
    1,
  );
  assert.equal(
    activityTraceLookupForMessage("room", live).finalMessageId,
    null,
  );
  const signed = message("signed", { pubkey: resident, isAgent: true });
  assert.equal(
    activityTraceLookupForMessage("room", signed).finalMessageId,
    "signed",
  );
  assert.equal(activityTraceLookupForMessage("room", message("human")), null);
});
test("restores a stopped focused-thread turn only beneath its own thread", () => {
  const head = message("head");
  const another = message("other");
  const make = (root) =>
    projectFocusedThreadTimeline({
      conversationId: "room",
      focusedHeadId: root.id,
      threadHeadMessage: root,
      roomMessages: [head, another],
      threadMessages: [],
      managedResponseSlots: [],
      activityTraces: [
        trace({ responseSurface: "thread", threadRootId: "head" }),
      ],
    });
  assert.equal(make(head).entries.length, 2);
  assert.equal(make(another).entries.length, 1);
});
test("deduplicates only exact public narration prefixes of provisional text", () => {
  const t = trace({
    entries: [
      { kind: "narration", text: "Checking. " },
      { kind: "activity", text: "Reading file" },
      { kind: "narration", text: "Found it. " },
    ],
  });
  assert.equal(
    provisionalReplyAfterNarration("Checking. Found it. Answer", t, true),
    "Answer",
  );
  assert.equal(
    provisionalReplyAfterNarration("Checking. Found it. Answer", t, false),
    "Checking. Found it. Answer",
  );
  assert.equal(
    provisionalReplyAfterNarration(
      "Checking. Found it. Answer",
      { ...t, truncated: true },
      true,
    ),
    "Checking. Found it. Answer",
  );
  assert.equal(
    provisionalReplyAfterNarration(
      "Checking. Found it. Answer",
      trace({ entries: [{ kind: "narration", text: "Work update withheld" }] }),
      true,
    ),
    "Checking. Found it. Answer",
  );
  assert.equal(
    provisionalReplyAfterNarration("Answer containing Checking. ", t, true),
    "Answer containing Checking. ",
  );
});
test("a permission decision between two narrations changes nothing about the reply", () => {
  const withDecision = trace({
    entries: [
      { kind: "narration", text: "Checking. " },
      { kind: "permission", text: "You allowed once: git status" },
      { kind: "narration", text: "Found it. " },
    ],
  });
  assert.equal(
    provisionalReplyAfterNarration(
      "Checking. Found it. Answer",
      withDecision,
      true,
    ),
    "Answer",
  );
  // A decision is never narration, so its own text is never stripped either.
  assert.equal(
    provisionalReplyAfterNarration(
      "You allowed once: git status",
      trace({
        entries: [{ kind: "permission", text: "You allowed once: git status" }],
      }),
      true,
    ),
    "You allowed once: git status",
  );
});

// Join follow-up: only a failed turn whose trail ends on the ran-out line
// stopped waiting; everything else keeps its own ending.
test("a turn ran out only when its trail ends on the line nobody answered", () => {
  const line = (sequence, kind, text, roomText = text, status = "failed") => ({
    id: `entry-${sequence}`,
    sequence,
    kind,
    text,
    roomText,
    status,
  });
  const ranOut = line(4, "permission", "No answer in time");
  const read = line(
    2,
    "activity",
    "Reading notes.md",
    "Reading a file",
    "done",
  );
  assert.equal(
    activityTraceRanOut(trace({ status: "failed", entries: [ranOut, read] })),
    true,
  );
  for (const status of ["completed", "cancelled", "interrupted", "working"])
    assert.equal(
      activityTraceRanOut(trace({ status, entries: [read, ranOut] })),
      false,
    );
  assert.equal(
    activityTraceRanOut(trace({ status: "failed", entries: [] })),
    false,
  );
  // The host numbers the line with the last sequence it had received, so it
  // can tie the step before it; storage order must not decide either way.
  const tiedStep = line(4, "activity", "Running tests");
  assert.equal(
    activityTraceRanOut(
      trace({ status: "failed", entries: [tiedStep, ranOut] }),
    ),
    true,
  );
  assert.equal(
    activityTraceRanOut(
      trace({ status: "failed", entries: [ranOut, tiedStep] }),
    ),
    true,
  );
  // Anything received after the line numbers higher, wherever it is stored.
  assert.equal(
    activityTraceRanOut(
      trace({
        status: "failed",
        entries: [line(5, "narration", "Trying again"), ranOut],
      }),
    ),
    false,
  );
  // A card ran out, the turn went on, then failed for its own reason.
  assert.equal(
    activityTraceRanOut(
      trace({
        status: "failed",
        entries: [ranOut, line(5, "activity", "Running tests")],
      }),
    ),
    false,
  );
  // The words alone are not enough: it must be the host's permission line,
  // the same for the owner and the room.
  assert.equal(
    activityTraceRanOut(
      trace({
        status: "failed",
        entries: [line(4, "narration", "No answer in time")],
      }),
    ),
    false,
  );
  assert.equal(
    activityTraceRanOut(
      trace({
        status: "failed",
        entries: [
          line(4, "permission", "No answer in time", "Declined a command"),
        ],
      }),
    ),
    false,
  );
  assert.equal(
    activityTraceRanOut(
      trace({
        status: "failed",
        entries: [
          line(4, "permission", "You said no: git push", "Declined a command"),
        ],
      }),
    ),
    false,
  );
});
