import assert from "node:assert/strict";
import test from "node:test";

import { describeMind, unreachableLine } from "./MindMnemos.tsx";

const mind = (newest) => ({ id: "wren", name: "Wren", memories: 2431, newest });
const said = (at) =>
  `2,431 memories · newest ${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;

test("a mind's line names its newest memory's day in the viewer's own time", () => {
  // Built from local parts, so it means the same in any time zone: a memory
  // made at half past seven this evening, stamped by the store in world time.
  const evening = new Date(2026, 10, 24, 19, 30);
  const stamp = evening.toISOString().replace("Z", "678+00:00");
  assert.equal(describeMind(mind(stamp)), said(new Date(2026, 10, 24)));
  // Only a calendar day, as the app handed over before: still that day.
  assert.equal(describeMind(mind("2026-11-16")), said(new Date(2026, 10, 16)));
  // Nothing, or what can't be read: only the count, never "Invalid Date".
  assert.equal(describeMind(mind(null)), "2,431 memories");
  assert.equal(describeMind(mind("soon")), "2,431 memories");
  assert.equal(describeMind(mind("2026-02-30")), "2,431 memories");
  assert.equal(describeMind({ ...mind(null), memories: 1 }), "1 memory");
});

test("a linked memory its resident can't reach says so, once, in plain words", () => {
  const status = (linked, reachable, mnemosReady = true) => ({
    grant: "g",
    scope: null,
    readerReady: true,
    linked,
    reachable,
    mnemosReady,
  });
  assert.equal(
    unreachableLine(status(true, false), "Luca"),
    "Luca can’t reach this memory right now. Its file has moved or been replaced since it was linked. Unlink it and link it again.",
  );
  assert.equal(unreachableLine(status(true, true), "Luca"), null);
  assert.equal(unreachableLine(status(false, false), "Luca"), null);
  // Mnemos itself missing keeps the words the tab says today.
  assert.equal(unreachableLine(status(true, false, false), "Luca"), null);
});
