import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

import { relayClient } from "@/shared/api/relayClient";
import {
  KIND_LUCA_EXCHANGE,
  KIND_STREAM_MESSAGE,
} from "@/shared/constants/kinds";
import { resetExchangeStore } from "./exchangeStore.ts";
import {
  exchangeCatchUp,
  resetExchangeCatchUp,
  retryExchangeCatchUp,
  startExchangeSync,
} from "./useExchangeSync.ts";

// Same fresh-start gap `startPersonaSync` guards: a live-only subscription
// replays from a since-cursor that stays undefined until the first live event,
// so a device that opens AFTER the head was published would show no exchange at
// all. The backfill fetch is what makes the strip correct on a cold open.
test("startExchangeSync backfills owner-authored heads before going live", () => {
  const fetchCalls = [];
  const liveCalls = [];
  mock.method(relayClient, "fetchEvents", (filter) => {
    fetchCalls.push(filter);
    return Promise.resolve([]);
  });
  mock.method(relayClient, "subscribeLive", (filter) => {
    liveCalls.push(filter);
    return Promise.resolve(() => Promise.resolve());
  });

  startExchangeSync("owner-pubkey", () => false);

  assert.equal(fetchCalls.length, 1, "must do exactly one backfill fetch");
  assert.deepEqual(fetchCalls[0].kinds, [KIND_LUCA_EXCHANGE]);
  assert.deepEqual(fetchCalls[0].authors, ["owner-pubkey"]);
  assert.ok(fetchCalls[0].limit > 0, "backfill must ask for history");

  assert.equal(liveCalls.length, 2, "must open both live subscriptions");
  assert.deepEqual(liveCalls[0].kinds, [KIND_LUCA_EXCHANGE]);
  assert.deepEqual(liveCalls[0].authors, ["owner-pubkey"]);
  assert.equal(liveCalls[0].limit, 0, "live subscription must not replay");
  assert.deepEqual(liveCalls[1].kinds, [KIND_STREAM_MESSAGE]);
  assert.equal(liveCalls[1].limit, 0, "turn subscription must not replay");

  mock.restoreAll();
});

// WP-68: what the catch-up can truthfully say, and no more.
const settled = () => new Promise((done) => setTimeout(done, 0));
const NOT_STARTED = { caughtUp: false, connected: false, errored: false };

/** Each backfill answers when the test says. */
function backfills() {
  const asked = [];
  mock.method(
    relayClient,
    "fetchEvents",
    () =>
      new Promise((resolve, reject) => {
        asked.push({ reject, resolve });
      }),
  );
  mock.method(relayClient, "subscribeLive", () =>
    Promise.resolve(() => Promise.resolve()),
  );
  return asked;
}

test("the catch-up says when it is connected, when it has caught up, and when it failed", async () => {
  const asked = backfills();
  const stop = startExchangeSync("owner-pubkey", () => false);
  assert.deepEqual(exchangeCatchUp(), NOT_STARTED);
  await settled();
  assert.equal(exchangeCatchUp().connected, true);
  assert.equal(exchangeCatchUp().caughtUp, false, "not before it answers");

  asked[0].reject(new Error("relay closed"));
  await settled();
  assert.equal(exchangeCatchUp().errored, true);
  assert.equal(exchangeCatchUp().caughtUp, false);

  retryExchangeCatchUp();
  assert.equal(asked.length, 2, "asking again reads the heads again");
  assert.equal(
    exchangeCatchUp().errored,
    true,
    "a failure stands until a catch-up answers",
  );
  asked[1].resolve([]);
  await settled();
  assert.deepEqual(exchangeCatchUp(), {
    caughtUp: true,
    connected: true,
    errored: false,
  });

  await stop();
  assert.deepEqual(
    exchangeCatchUp(),
    NOT_STARTED,
    "it is no one's once stopped",
  );
  mock.restoreAll();
});

test("the catch-up has caught up only once every head it found is read back", async () => {
  globalThis.window = Object.assign(new EventTarget(), {
    crypto: globalThis.crypto,
  });
  const owner = "a".repeat(64);
  const head = {
    content: JSON.stringify({
      bucket: 3,
      conversation_id: "room",
      deadline: 4_000_000_000,
      depth: 1,
      exchange_id: "2".repeat(64),
      members: [owner],
      opened_by: owner,
      owner,
      protocol: "luca.exchange.v1",
      root_event_id: "e".repeat(64),
      state: "open",
    }),
    pubkey: owner,
  };
  const reads = [];
  mockIPC((command) => {
    if (command === "get_exchange")
      return new Promise((resolve, reject) => reads.push({ reject, resolve }));
  });
  const asked = backfills();

  const stop = startExchangeSync(owner, () => false);
  asked[0].resolve([head]);
  await settled();
  assert.equal(reads.length, 1, "the head's count is asked for");
  assert.equal(exchangeCatchUp().caughtUp, false, "not before it is read back");
  reads[0].reject(new Error("relay unreachable"));
  await settled();
  assert.equal(exchangeCatchUp().errored, true);

  retryExchangeCatchUp();
  asked[1].resolve([head]);
  await settled();
  reads[1].resolve(null);
  await settled();
  assert.deepEqual(exchangeCatchUp(), {
    caughtUp: true,
    connected: true,
    errored: false,
  });

  await stop();
  resetExchangeStore();
  clearMocks();
  delete globalThis.window;
  mock.restoreAll();
});

// WP-68 round 2: the catch-up is held at module level, so it is reset with
// the community, beside the exchanges themselves.
test("the catch-up is reset with the community: its standing and its way of asking again", async () => {
  const asked = backfills();
  const stop = startExchangeSync("owner-pubkey", () => false);
  await settled();
  asked[0].reject(new Error("relay closed"));
  await settled();
  assert.deepEqual(exchangeCatchUp(), {
    caughtUp: false,
    connected: true,
    errored: true,
  });

  resetExchangeCatchUp();
  assert.deepEqual(
    exchangeCatchUp(),
    NOT_STARTED,
    "the old community's failure is not the new one's",
  );
  retryExchangeCatchUp();
  assert.equal(asked.length, 1, "nor is its way of asking again");

  await stop();
  assert.deepEqual(exchangeCatchUp(), NOT_STARTED);
  mock.restoreAll();
});

test("resetCommunityState resets the catch-up, beside the exchanges", async () => {
  const init = await readFile(
    new URL("../communities/useCommunityInit.ts", import.meta.url),
    "utf8",
  );
  const start = init.indexOf("function resetCommunityState(");
  assert.ok(start >= 0, "resetCommunityState is defined");
  const body = init.slice(start, init.indexOf("\n}\n", start));
  assert.match(
    body,
    /\n {2}resetExchangeStore\(\);\n {2}resetExchangeCatchUp\(\);\n/,
  );
  assert.match(
    init,
    /import \{ resetExchangeCatchUp \} from "@\/features\/exchange\/useExchangeSync";/,
  );
});
