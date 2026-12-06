import assert from "node:assert/strict";
import test from "node:test";

import { LET_GO_AFTER_MS, placeClock } from "./placeClock.ts";

/** A made-up window and time: `shown` and `now` are the test's to move;
 *  `run(ms)` fires every timer due by then, as the time passes. */
function world() {
  const w = {
    shown: true,
    now: 1_000,
    timers: new Map(),
    nextId: 1,
    visible: () => w.shown,
    clock: () => w.now,
    later(run, ms) {
      const id = w.nextId++;
      w.timers.set(id, { at: w.now + ms, run });
      return id;
    },
    cancel(id) {
      w.timers.delete(id);
    },
    /** Time passes; timers fire only if `fire`. */
    pass(ms, fire = true) {
      w.now += ms;
      if (!fire) return;
      for (const [id, t] of [...w.timers])
        if (t.at <= w.now) {
          w.timers.delete(id);
          t.run();
        }
    },
  };
  return w;
}

const make = (w) =>
  placeClock({
    visible: w.visible,
    now: w.clock,
    later: w.later,
    cancel: w.cancel,
  });

const hide = (w, c) => {
  w.shown = false;
  c.look();
};
const show = (w, c) => {
  w.shown = true;
  c.look();
};

test("hidden a little while: the same holding, nothing let go", () => {
  const w = world();
  const c = make(w);
  const first = c.snapshot();
  assert.deepEqual(first, { visible: true, hold: 1 });
  hide(w, c);
  assert.deepEqual(c.snapshot(), { visible: false, hold: 1 });
  w.pass(10_000);
  assert.equal(c.snapshot().hold, 1);
  show(w, c);
  assert.deepEqual(c.snapshot(), { visible: true, hold: 1 });
  // Its timer went with the showing.
  assert.equal(w.timers.size, 0);
});

test("hidden two minutes: let go while still hidden, then a new holding", () => {
  const w = world();
  const c = make(w);
  let told = 0;
  c.subscribe(() => told++);
  hide(w, c);
  w.pass(LET_GO_AFTER_MS - 1);
  assert.equal(c.snapshot().hold, 1);
  w.pass(1);
  assert.deepEqual(c.snapshot(), { visible: false, hold: null });
  show(w, c);
  assert.deepEqual(c.snapshot(), { visible: true, hold: 2 });
  assert.equal(told, 3);
});

test("a timer that ran late is not trusted: the time hidden decides on showing", () => {
  const w = world();
  const c = make(w);
  hide(w, c);
  // Two minutes and more pass, and the slowed timer hasn't fired.
  w.pass(LET_GO_AFTER_MS + 5_000, false);
  assert.equal(c.snapshot().hold, 1);
  show(w, c);
  // Straight to a new holding: what was held under 1 is never drawn again.
  assert.deepEqual(c.snapshot(), { visible: true, hold: 2 });
  assert.equal(w.timers.size, 0);
});

test("the same snapshot until something changes; a repeated look changes nothing", () => {
  const w = world();
  const c = make(w);
  const a = c.snapshot();
  c.look();
  assert.equal(c.snapshot(), a);
  hide(w, c);
  const b = c.snapshot();
  c.look();
  assert.equal(c.snapshot(), b);
  // Only one timer, however often it looks while hidden.
  assert.equal(w.timers.size, 1);
});

test("stopped and looked at again while hidden, it keeps the time left", () => {
  const w = world();
  const c = make(w);
  hide(w, c);
  w.pass(100_000);
  c.stop();
  assert.equal(w.timers.size, 0);
  c.look();
  assert.equal(w.timers.size, 1);
  w.pass(20_000);
  assert.equal(c.snapshot().hold, null);
});

test("made while the window is hidden, it holds nothing until shown; then as ever", () => {
  const w = world();
  w.shown = false;
  const c = make(w);
  // Nothing held yet, so nothing to keep and no timer.
  assert.deepEqual(c.snapshot(), { visible: false, hold: null });
  assert.equal(w.timers.size, 0);
  c.look();
  w.pass(LET_GO_AFTER_MS * 2);
  assert.deepEqual(c.snapshot(), { visible: false, hold: null });
  assert.equal(w.timers.size, 0);
  // Shown: the first holding begins.
  show(w, c);
  assert.deepEqual(c.snapshot(), { visible: true, hold: 1 });
  // Hidden after that: kept the two minutes, then let go, as always.
  hide(w, c);
  w.pass(LET_GO_AFTER_MS - 1);
  assert.deepEqual(c.snapshot(), { visible: false, hold: 1 });
  w.pass(1);
  assert.deepEqual(c.snapshot(), { visible: false, hold: null });
  show(w, c);
  assert.deepEqual(c.snapshot(), { visible: true, hold: 2 });
});

test("told to let go now: as the two minutes running out, only while hidden", () => {
  const w = world();
  const c = make(w);
  // On screen it changes nothing.
  c.letGoNow();
  assert.deepEqual(c.snapshot(), { visible: true, hold: 1 });
  hide(w, c);
  w.pass(30_000);
  let told = 0;
  c.subscribe(() => told++);
  c.letGoNow();
  assert.deepEqual(c.snapshot(), { visible: false, hold: null });
  assert.equal(w.timers.size, 0);
  // Its timer is gone with it: nothing fires later, and saying it twice
  // changes nothing.
  w.pass(LET_GO_AFTER_MS);
  c.letGoNow();
  assert.equal(told, 1);
  show(w, c);
  assert.deepEqual(c.snapshot(), { visible: true, hold: 2 });
});
