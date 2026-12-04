import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

// A namespace import on purpose: the test hook is looked up at call time, so
// a build without it fails these tests on their assertions, not on an import.
import * as store from "./managedPresentationStore.ts";
import { managedOperationalCopy } from "./lib/managedOperationalStatus.ts";

const conversationId = "11111111-1111-4111-8111-111111111111";
const residentPubkey = "11".repeat(32);
const receiptId = "22".repeat(32);
const EPOCH = Date.parse("2026-12-03T22:00:00Z");

const CANT_REACH = "Can’t reach Claude · Still trying";
const COULDNT_REACH = "Couldn’t reach Claude · Check your connection";

let sequence = 0;
let calls = [];
let answer = () => Promise.resolve({ status: "reachable", provider: "Claude" });

function frame(kind, extra = {}) {
  sequence += 1;
  return {
    protocol: "luca.managed.presentation.v1",
    kind,
    resident_pubkey: residentPubkey,
    conversation_id: conversationId,
    turn_id: "turn-1",
    dispatch_receipt_id: receiptId,
    session_epoch: 7,
    sequence,
    ...extra,
  };
}

function turn() {
  const [uiKey] = store.getManagedPresentationTurnKeysSnapshot(conversationId);
  return uiKey ? store.getManagedPresentationTurn(uiKey) : null;
}

/** The words the row and its status line read for this turn right now. */
function rowWords() {
  const current = turn();
  return (
    managedOperationalCopy(
      current.phase,
      current.failure,
      null,
      current.modelUnreachable ?? null,
    )?.label ?? null
  );
}

/** The words the shelf reads for this resident right now. */
function shelfWords() {
  // The shelf reads the published snapshot, which a paint commits.
  store.flushManagedPresentationSchedulerForTests();
  const activity = store
    .getManagedPresentationActivitySnapshot(conversationId)
    .get(residentPubkey);
  if (!activity) return null;
  return (
    managedOperationalCopy(
      activity.phase,
      activity.failure,
      activity.handoffTargetName,
      activity.modelUnreachable ?? null,
    )?.label ?? null
  );
}

async function settle() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Advance the desktop clock a second at a time, as the real feed would:
 *  a liveness frame every ten seconds, nothing else. */
async function silence(ms, { liveness = true } = {}) {
  for (let step = 0; step < ms; step += 1_000) {
    mock.timers.tick(1_000);
    if (liveness && (Date.now() - EPOCH) % 10_000 === 0) {
      store.ingestManagedPresentationFrame(frame("liveness"));
    }
    await settle();
  }
}

function startTurn() {
  store.seedManagedPresentations(conversationId, receiptId, [residentPubkey]);
  store.ingestManagedPresentationFrame(frame("turn_started"));
}

function callTimes() {
  return calls.map((at) => (at - EPOCH) / 1_000);
}

beforeEach(() => {
  sequence = 0;
  calls = [];
  answer = () => Promise.resolve({ status: "reachable", provider: "Claude" });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: EPOCH });
  store.setManagedModelReachabilityProbeForTests?.((pubkey) => {
    assert.equal(pubkey, residentPubkey);
    calls.push(Date.now());
    return answer();
  });
});

afterEach(() => {
  store.resetManagedPresentationStore();
  store.setManagedModelReachabilityProbeForTests?.(null);
  mock.timers.reset();
});

describe("the desktop's own check on a silent turn", () => {
  it("tests after 15 s of silence and speaks only after a second failed test, 5 s later", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(14_000);
    assert.deepEqual(callTimes(), [], "no test before 15 s of silence");
    await silence(1_000);
    assert.deepEqual(callTimes(), [15], "the first test at 15 s");
    assert.equal(rowWords(), null, "one failed test shows nothing");
    assert.equal(turn().phase, "thinking");
    await silence(4_000);
    assert.deepEqual(callTimes(), [15]);
    assert.equal(rowWords(), null);
    await silence(1_000);
    assert.deepEqual(callTimes(), [15, 20], "the confirming test 5 s later");
    assert.equal(rowWords(), CANT_REACH);
    assert.equal(shelfWords(), CANT_REACH);
    assert.equal(
      managedOperationalCopy(
        turn().phase,
        turn().failure,
        null,
        turn().modelUnreachable,
      ).tone,
      "attention",
    );
    assert.equal(turn().phase, "thinking", "the phase itself is untouched");
    await silence(15_000);
    assert.deepEqual(callTimes(), [15, 20, 35], "then every 15 s");
  });

  it("costs one test per 15 s on a healthy long think and never changes the words", async () => {
    startTurn();
    for (let second = 0; second < 60; second += 1) {
      await silence(1_000);
      assert.equal(rowWords(), null);
      assert.equal(turn().modelUnreachable ?? null, null);
    }
    assert.deepEqual(callTimes(), [15, 30, 45, 60]);
  });

  it("clears on the first test that succeeds", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(20_000);
    assert.equal(rowWords(), CANT_REACH);
    answer = () => Promise.resolve({ status: "reachable", provider: "Claude" });
    await silence(15_000);
    assert.deepEqual(callTimes(), [15, 20, 35]);
    assert.equal(rowWords(), null);
    assert.equal(shelfWords(), null);
    assert.equal(turn().modelUnreachable, null);
    assert.equal(turn().phase, "thinking");
  });

  it("clears on the first frame that is not liveness, and ignores a test that answers after it", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(20_000);
    assert.equal(rowWords(), CANT_REACH);
    store.ingestManagedPresentationFrame(
      frame("public_chunk", { public_chunk: "Here it comes." }),
    );
    assert.equal(turn().modelUnreachable, null);
    assert.equal(turn().phase, "writing");
    assert.equal(rowWords(), null);

    // Silence starts over from that frame: nothing for 15 s.
    await silence(14_000);
    assert.deepEqual(callTimes(), [15, 20]);

    // A test in flight when a real frame lands does not count.
    let release;
    answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ status: "unreachable", provider: "Claude" });
      });
    await silence(1_000);
    assert.deepEqual(callTimes(), [15, 20, 35]);
    store.ingestManagedPresentationFrame(frame("phase", { phase: "working" }));
    release();
    await settle();
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    await silence(5_000);
    assert.deepEqual(
      callTimes(),
      [15, 20, 35],
      "the stale failure starts no confirming test",
    );
    assert.equal(rowWords(), null);
  });

  it("ends honestly: a failure while it can't reach the model says so, with no change otherwise", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(20_000);
    store.ingestManagedPresentationFrame(
      frame("failed", { failure: "runtime" }),
    );
    assert.equal(turn().phase, "failed");
    assert.equal(rowWords(), COULDNT_REACH);
    assert.equal(shelfWords(), COULDNT_REACH);
    await silence(30_000);
    assert.deepEqual(callTimes(), [15, 20], "a finished turn is never tested");
  });

  it("a failure with no can't-reach before it reads as today", async () => {
    startTurn();
    await silence(20_000);
    store.ingestManagedPresentationFrame(
      frame("failed", { failure: "runtime" }),
    );
    assert.equal(rowWords(), "Resident stopped unexpectedly");
    assert.equal(shelfWords(), "Resident stopped unexpectedly");
  });

  it("a failure within 30 s after it cleared still says it couldn't reach the model; later, it doesn't", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(20_000);
    answer = () => Promise.resolve({ status: "reachable", provider: "Claude" });
    await silence(15_000);
    assert.equal(rowWords(), null, "cleared at 35 s");
    await silence(25_000);
    store.ingestManagedPresentationFrame(
      frame("failed", { failure: "runtime" }),
    );
    assert.equal(rowWords(), COULDNT_REACH, "failed 25 s after it cleared");
  });

  it("a failure more than 30 s after it cleared reads as today", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(20_000);
    answer = () => Promise.resolve({ status: "reachable", provider: "Claude" });
    await silence(15_000);
    await silence(31_000);
    store.ingestManagedPresentationFrame(
      frame("failed", { failure: "runtime" }),
    );
    assert.equal(rowWords(), "Resident stopped unexpectedly");
  });

  it("Stop is unchanged after can't-reach", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(20_000);
    store.ingestManagedPresentationFrame(frame("cancelled"));
    assert.equal(rowWords(), "Stopped · Response may be incomplete");
  });

  it("an unknown answer changes nothing, ever", async () => {
    answer = () => Promise.resolve({ status: "unknown", provider: null });
    startTurn();
    for (let second = 0; second < 60; second += 1) {
      await silence(1_000);
      assert.equal(rowWords(), null);
    }
    assert.deepEqual(callTimes(), [15, 30, 45, 60]);
    store.ingestManagedPresentationFrame(
      frame("failed", { failure: "runtime" }),
    );
    assert.equal(rowWords(), "Resident stopped unexpectedly");
  });

  it("a check that hangs or throws leaves the row as it was, and the turn's frames still apply", async () => {
    answer = () => new Promise(() => {});
    startTurn();
    await silence(40_000);
    assert.ok(calls.length >= 1, "the hanging check was asked");
    assert.equal(rowWords(), null);
    store.ingestManagedPresentationFrame(
      frame("public_chunk", { public_chunk: "Still arriving." }),
    );
    assert.equal(turn().phase, "writing");

    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    await silence(20_000);
    assert.equal(rowWords(), CANT_REACH);
    answer = () => Promise.reject(new Error("command failed"));
    await silence(15_000);
    assert.equal(rowWords(), CANT_REACH, "a throw keeps what was shown");
    store.ingestManagedPresentationFrame(frame("phase", { phase: "working" }));
    assert.equal(turn().phase, "working");
    assert.equal(rowWords(), null);
  });

  it("names the model plainly when the provider has no name", async () => {
    answer = () => Promise.resolve({ status: "unreachable", provider: null });
    startTurn();
    await silence(20_000);
    assert.equal(rowWords(), "Can’t reach the model · Still trying");
  });

  it("tests only a turn in flight: not a waking resident, not a finished turn", async () => {
    store.seedManagedPresentations(
      conversationId,
      receiptId,
      [residentPubkey],
      "timeline",
      {
        wakingResidentPubkeys: new Set([residentPubkey]),
      },
    );
    await silence(30_000, { liveness: false });
    assert.deepEqual(callTimes(), [], "a waking resident is not tested");
    store.ingestManagedPresentationFrame(frame("turn_started"));
    store.ingestManagedPresentationFrame(frame("completed"));
    await silence(30_000, { liveness: false });
    assert.deepEqual(callTimes(), [], "a completed turn is not tested");
  });

  it("keeps nothing past the store's reset", async () => {
    answer = () =>
      Promise.resolve({ status: "unreachable", provider: "Claude" });
    startTurn();
    await silence(15_000);
    assert.deepEqual(callTimes(), [15]);
    store.resetManagedPresentationStore();
    await silence(30_000, { liveness: false });
    assert.deepEqual(callTimes(), [15]);
    startTurn();
    await silence(15_000);
    assert.equal(rowWords(), null, "the old failed test is not carried over");
  });
});
