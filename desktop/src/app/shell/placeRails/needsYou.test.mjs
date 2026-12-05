import assert from "node:assert/strict";
import test from "node:test";

import { needsYouCount, needsYouNote, orderNeedsYou } from "./needsYou.ts";
import { pickIdOf } from "./placePicks.ts";

test("needsYou_newestFirst_timelessRequestsLead", () => {
  const ordered = orderNeedsYou([
    { key: "proposal:old", at: 1_000 },
    { key: "permission:a", at: null },
    { key: "exchange:new", at: 5_000 },
    { key: "question:b", at: null },
  ]);
  assert.deepEqual(
    ordered.map((entry) => entry.key),
    ["permission:a", "question:b", "exchange:new", "proposal:old"],
  );
});

test("needsYou_countsEveryKind_andSaysNothingAtZero", () => {
  assert.equal(
    needsYouCount({
      permissions: 1,
      questions: 1,
      proposals: 1,
      pausedExchanges: 1,
    }),
    4,
  );
  // A resident's ask to start a project is waiting on you too (WP-44).
  assert.equal(
    needsYouCount({
      permissions: 1,
      questions: 0,
      proposals: 1,
      projects: 2,
      pausedExchanges: 0,
    }),
    4,
  );
  // A followed session in another app that waits on you counts once (WP-80).
  assert.equal(
    needsYouCount({
      permissions: 1,
      questions: 0,
      proposals: 0,
      pausedExchanges: 0,
      followed: 2,
    }),
    3,
  );
  assert.equal(needsYouNote(0), undefined);
  assert.equal(needsYouNote(4), "4");
  assert.equal(needsYouNote(140), "99+");
});

test("activity_streamWords_onlyItsOwn", () => {
  // Needs you left Activity for the top of Chats (WP-34): Activity's one
  // stream is All activity.
  assert.equal(pickIdOf("activity", { stream: "all" }), "all");
  assert.equal(pickIdOf("activity", { stream: "needs-you" }), null);
  assert.equal(pickIdOf("activity", { stream: "side" }), null);
  assert.equal(pickIdOf("activity", { stream: "elsewhere" }), null);
});
