import assert from "node:assert/strict";
import test from "node:test";

import {
  cardForNotification,
  notificationIdFor,
  openCardsOf,
  resetWaitingOnYouStore,
  takeNewCards,
} from "./waitingOnYouStore.ts";

function card(pendingId) {
  return {
    conversationId: "room-a",
    kind: "question",
    pendingId,
    residentPubkey: "abcd",
  };
}

test("takeNewCards_firstReadIsAlreadyTold_thenEachNewCardOnce", () => {
  resetWaitingOnYouStore();
  assert.deepEqual(takeNewCards([card("open-before")]), []);
  assert.deepEqual(
    takeNewCards([card("open-before"), card("new")]).map((c) => c.pendingId),
    ["new"],
  );
  // Never twice, even after it left and came back in a later read.
  assert.deepEqual(takeNewCards([card("new")]), []);
  assert.deepEqual(takeNewCards([]), []);
  assert.deepEqual(takeNewCards([card("new")]), []);
});

test("takeNewCards_afterACommunitySwitch_startsAsAFirstRead", () => {
  resetWaitingOnYouStore();
  takeNewCards([]);
  assert.equal(takeNewCards([card("a")]).length, 1);
  resetWaitingOnYouStore();
  assert.deepEqual(takeNewCards([card("a"), card("b")]), []);
  assert.equal(takeNewCards([card("a"), card("b"), card("c")]).length, 1);
});

test("openCardsOf_joinsBothListsInOneShape", () => {
  const cards = openCardsOf(
    [
      {
        askedAtMs: 1_700_000_000_000,
        pendingId: "p-1",
        request: { conversationId: "room-a", residentPubkey: "ABCD" },
      },
    ],
    [
      {
        pendingId: "q-1",
        request: { conversationId: "room-b", residentPubkey: "FFFF" },
      },
    ],
  );
  assert.deepEqual(cards, [
    {
      askedAtMs: 1_700_000_000_000,
      conversationId: "room-a",
      kind: "permission",
      pendingId: "p-1",
      residentPubkey: "abcd",
    },
    {
      askedAtMs: undefined,
      conversationId: "room-b",
      kind: "question",
      pendingId: "q-1",
      residentPubkey: "ffff",
    },
  ]);
});

test("notificationIdFor_isRandomNeverTheCardsId_andForgottenOnASwitch", () => {
  resetWaitingOnYouStore();
  const pendingId = "sha256-of-a-request";
  const first = notificationIdFor(pendingId);
  const second = notificationIdFor(pendingId);
  assert.notEqual(first, pendingId);
  assert.notEqual(first, second, "a fresh id for every notification");
  assert.equal(cardForNotification(first), pendingId);
  assert.equal(cardForNotification(second), pendingId);
  assert.equal(cardForNotification("made-up"), null);
  resetWaitingOnYouStore();
  assert.equal(cardForNotification(first), null);
});
