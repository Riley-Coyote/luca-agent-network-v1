import assert from "node:assert/strict";
import test from "node:test";

import {
  askedAt,
  cardFor,
  shouldNotifyWaitingCard,
  waitingElsewhere,
  waitingFor,
  waitingLine,
  waitingNotification,
} from "./waitingOnYou.ts";

const ASKED = Date.UTC(2026, 11, 4, 14, 0, 0);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

test("waitingFor_saysNowThenMinutesThenHours", () => {
  assert.equal(waitingFor(ASKED, ASKED + 30 * SECOND), "now");
  assert.equal(waitingFor(ASKED, ASKED + 12 * MINUTE), "Waiting 12 min");
  assert.equal(waitingFor(ASKED, ASKED + 3 * HOUR), "Waiting 3 hours");
  assert.equal(waitingFor(ASKED, ASKED + HOUR + 5 * MINUTE), "Waiting 1 hour");
  assert.equal(waitingFor(ASKED, ASKED + 59 * MINUTE), "Waiting 59 min");
});

test("waitingFor_withoutAStamp_staysNow", () => {
  assert.equal(waitingFor(undefined, ASKED), "now");
  assert.equal(waitingFor(null, ASKED), "now");
  assert.equal(waitingFor(Number.NaN, ASKED), "now");
  // A clock that went backwards never shows a negative wait.
  assert.equal(waitingFor(ASKED, ASKED - 5 * MINUTE), "now");
});

test("askedAt_appearsOnlyAfterTheFirstMinute", () => {
  assert.equal(askedAt(ASKED, ASKED + 30 * SECOND, "en-US"), null);
  assert.equal(askedAt(ASKED, ASKED + MINUTE, "en-US"), null);
  assert.equal(askedAt(undefined, ASKED + 12 * MINUTE, "en-US"), null);
  const twelve = askedAt(ASKED, ASKED + 12 * MINUTE, "en-US");
  assert.ok(twelve?.startsWith("Asked "), twelve ?? "");
  const time = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ASKED));
  assert.equal(twelve, `Asked ${time}`);
});

test("askedAt_onAnotherDay_namesTheDay", () => {
  const later = askedAt(ASKED, ASKED + 30 * HOUR, "en-US");
  const expected = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
  }).format(new Date(ASKED));
  assert.equal(later, `Asked ${expected}`);
});

test("waitingWords_areTheNeedsYouWords", () => {
  assert.equal(waitingLine("question"), "Waiting for your answer");
  assert.equal(waitingLine("permission"), "Waiting for your OK");
  assert.equal(
    waitingElsewhere("question", "Garden plans"),
    "Has a question waiting in Garden plans",
  );
  assert.equal(
    waitingElsewhere("permission", "Garden plans"),
    "Needs your OK in Garden plans",
  );
});

test("waitingNotification_namesWhoAndWhere_neverTheAsk", () => {
  assert.deepEqual(waitingNotification("question", "Atlas", "Garden plans"), {
    body: "Waiting for your answer in Garden plans",
    title: "Atlas has a question",
  });
  assert.deepEqual(waitingNotification("permission", "Atlas", "Garden plans"), {
    body: "Waiting for your answer in Garden plans",
    title: "Atlas needs your OK",
  });
});

function notify(overrides = {}) {
  return shouldNotifyWaitingCard({
    alreadyConsidered: false,
    appInFront: false,
    conversationId: "room-a",
    conversationMuted: false,
    desktopEnabled: true,
    directMessageAlertsEnabled: true,
    stillOpen: true,
    viewingConversationId: "room-a",
    ...overrides,
  });
}

test("notify_whenTheAppIsNotInFront_orAnotherConversationIsOnScreen", () => {
  assert.equal(notify(), true, "app behind, same conversation on screen");
  assert.equal(
    notify({ appInFront: true, viewingConversationId: "room-b" }),
    true,
    "app in front, another conversation on screen",
  );
  assert.equal(
    notify({ appInFront: true, viewingConversationId: null }),
    true,
    "app in front, no conversation on screen",
  );
  assert.equal(
    notify({ appInFront: true, viewingConversationId: "room-a" }),
    false,
    "looking right at it",
  );
});

test("notify_onceAtMost_andNeverForAnAnsweredCard", () => {
  assert.equal(notify({ alreadyConsidered: true }), false);
  assert.equal(notify({ stillOpen: false }), false);
});

test("notify_obeysTheDirectMessageSwitchesAndMutes", () => {
  assert.equal(notify({ desktopEnabled: false }), false);
  assert.equal(notify({ directMessageAlertsEnabled: false }), false);
  assert.equal(notify({ conversationMuted: true }), false);
});

test("cardFor_findsTheResidentsCardHereOrElsewhere", () => {
  const cards = [
    {
      askedAtMs: ASKED + MINUTE,
      conversationId: "room-b",
      kind: "permission",
      pendingId: "p-1",
      residentPubkey: "abcd",
    },
    {
      askedAtMs: ASKED,
      conversationId: "room-c",
      kind: "question",
      pendingId: "q-1",
      residentPubkey: "abcd",
    },
    {
      askedAtMs: ASKED,
      conversationId: "room-a",
      kind: "question",
      pendingId: "q-other",
      residentPubkey: "ffff",
    },
  ];
  assert.equal(cardFor(cards, "ABCD", "room-b").here?.pendingId, "p-1");
  assert.equal(cardFor(cards, "ABCD", "room-b").elsewhere, null);
  // Elsewhere: the oldest of its cards.
  assert.equal(cardFor(cards, "abcd", "room-a").elsewhere?.pendingId, "q-1");
  assert.equal(cardFor(cards, "abcd", "room-a").here, null);
  assert.deepEqual(cardFor(cards, "1234", "room-a"), {
    elsewhere: null,
    here: null,
  });
  assert.deepEqual(cardFor(cards, null, "room-a"), {
    elsewhere: null,
    here: null,
  });
});
