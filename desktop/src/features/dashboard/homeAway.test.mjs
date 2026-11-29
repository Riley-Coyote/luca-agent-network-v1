import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import {
  HOME_AWAY_AFTER_MS,
  homeAwayLeave,
  homeAwayLooked,
  homeAwayParse,
  homeAwayStart,
  homeAwayStory,
  resetHomeAway,
  startHomeAway,
  subscribeHomeAway,
} from "./homeAway.ts";

const MINUTE = 60_000;
const T = Date.parse("2026-11-28T19:30:00");

describe("homeAwayStart", () => {
  it("the first time ever: the story starts now", () => {
    assert.deepEqual(homeAwayStart(null, T), {
      lastHere: T,
      looked: false,
      since: T,
    });
  });

  it("after an away while closed, moves up to when he was last here, if he had looked", () => {
    const kept = { lastHere: T - 30 * MINUTE, looked: true, since: T - 99 };
    assert.deepEqual(homeAwayStart(kept, T), {
      lastHere: T,
      looked: false,
      since: T - 30 * MINUTE,
    });
    // Not looked: the story keeps growing from where it began.
    assert.deepEqual(homeAwayStart({ ...kept, looked: false }, T), {
      lastHere: T,
      looked: false,
      since: T - 99,
    });
  });

  it("a quick restart is no away: what was kept stays", () => {
    const kept = { lastHere: T - 2 * MINUTE, looked: true, since: T - 99 };
    assert.deepEqual(homeAwayStart(kept, T), { ...kept, lastHere: T });
  });
});

describe("homeAwayLeave", () => {
  it("moves the story up only after a look", () => {
    const record = { lastHere: T, looked: true, since: T - 99 };
    assert.deepEqual(homeAwayLeave(record, T + 5), {
      lastHere: T + 5,
      looked: false,
      since: T + 5,
    });
    assert.deepEqual(homeAwayLeave({ ...record, looked: false }, T + 5), {
      lastHere: T + 5,
      looked: false,
      since: T - 99,
    });
  });
});

describe("homeAwayParse", () => {
  it("reads only a whole record", () => {
    assert.equal(homeAwayParse(null), null);
    assert.equal(homeAwayParse("not json"), null);
    assert.equal(
      homeAwayParse(JSON.stringify({ lastHere: T, since: T })),
      null,
    );
    assert.deepEqual(
      homeAwayParse(JSON.stringify({ lastHere: T, looked: false, since: T })),
      { lastHere: T, looked: false, since: T },
    );
  });

  it("a time that is not a real time is a first run (WP-69 round 3)", () => {
    const kept = (lastHere, since) =>
      homeAwayParse(JSON.stringify({ lastHere, looked: true, since }));
    const old = Date.parse("2019-06-01T12:00:00Z");
    for (const bad of [-5, 0, 1, old]) {
      assert.equal(kept(bad, bad), null, `both ${bad}`);
      // One good value beside one bad one is no record either.
      assert.equal(kept(T, bad), null, `since ${bad}`);
      assert.equal(kept(bad, T), null, `lastHere ${bad}`);
    }
    assert.equal(kept(T, "1"), null);
    assert.equal(
      homeAwayParse('{"lastHere":1e999,"since":1,"looked":true}'),
      null,
    );
    assert.deepEqual(kept(T, T - 5), {
      lastHere: T,
      looked: true,
      since: T - 5,
    });
  });

  it("the store starts a first run over a record of unreal times", () => {
    const store = new Map([
      [
        "polyphonic-home-away-v1:one",
        JSON.stringify({ lastHere: -5, looked: true, since: -5 }),
      ],
    ]);
    const target = new EventTarget();
    globalThis.window = {
      addEventListener: (...all) => target.addEventListener(...all),
      removeEventListener: (...all) => target.removeEventListener(...all),
    };
    globalThis.localStorage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
    };
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T });
    try {
      const stop = startHomeAway("one", { main: true });
      assert.deepEqual(homeAwayStory(), { away: false, backAt: T, since: T });
      stop();
    } finally {
      resetHomeAway();
      mock.timers.reset();
      delete globalThis.window;
      delete globalThis.localStorage;
    }
  });
});

/** A window that can be told he did something, and this Mac's storage. */
function fakeWindow() {
  const target = new EventTarget();
  const counts = {};
  const win = {
    addEventListener(type, listener, options) {
      counts[type] = (counts[type] ?? 0) + 1;
      target.addEventListener(type, listener, options);
    },
    removeEventListener(type, listener, options) {
      counts[type] = (counts[type] ?? 0) - 1;
      target.removeEventListener(type, listener, options);
    },
    dispatchEvent: (event) => target.dispatchEvent(event),
  };
  const store = new Map();
  const storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
  };
  return { counts, storage, store, win };
}

describe("startHomeAway", () => {
  let fake;
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T });
    fake = fakeWindow();
    globalThis.window = fake.win;
    globalThis.localStorage = fake.storage;
  });
  afterEach(() => {
    resetHomeAway();
    mock.timers.reset();
    delete globalThis.window;
    delete globalThis.localStorage;
  });

  const key = "polyphonic-home-away-v1:one";
  const kept = () => JSON.parse(fake.store.get(key));
  const move = () => fake.win.dispatchEvent(new Event("pointermove"));

  it("is away after ten minutes without input, and back at the first input", () => {
    let told = 0;
    const stop = subscribeHomeAway(() => {
      told += 1;
    });
    startHomeAway("one", { main: true });
    assert.deepEqual(homeAwayStory(), { away: false, backAt: T, since: T });
    homeAwayLooked();
    mock.timers.tick(2 * MINUTE);
    move();
    mock.timers.tick(HOME_AWAY_AFTER_MS - 1);
    assert.equal(homeAwayStory()?.away, false);
    mock.timers.tick(1);
    // Looked: since moves up to when he was last here.
    assert.deepEqual(homeAwayStory(), {
      away: true,
      backAt: T,
      since: T + 2 * MINUTE,
    });
    mock.timers.tick(20 * MINUTE);
    move();
    assert.deepEqual(homeAwayStory(), {
      away: false,
      backAt: T + 32 * MINUTE,
      since: T + 2 * MINUTE,
    });
    // Started, away, back: told three times, never for input alone.
    assert.equal(told, 3);
    stop();
  });

  it("without a look, since stays where it was", () => {
    startHomeAway("one", { main: true });
    mock.timers.tick(HOME_AWAY_AFTER_MS);
    assert.deepEqual(homeAwayStory(), { away: true, backAt: T, since: T });
    assert.equal(kept().since, T);
  });

  it("a look while away is no look", () => {
    startHomeAway("one", { main: true });
    mock.timers.tick(HOME_AWAY_AFTER_MS);
    homeAwayLooked();
    assert.equal(kept().looked, false);
  });

  it("writes when he was last here at most once a minute", () => {
    startHomeAway("one", { main: true });
    const writes = [];
    const set = fake.storage.setItem;
    fake.storage.setItem = (k, v) => {
      writes.push(JSON.parse(v).lastHere);
      set(k, v);
    };
    for (let second = 1; second <= 150; second += 1) {
      mock.timers.tick(1000);
      move();
    }
    assert.deepEqual(writes, [T + MINUTE, T + 2 * MINUTE]);
  });

  it("each community keeps its own story", () => {
    startHomeAway("one", { main: true });
    homeAwayLooked();
    mock.timers.tick(HOME_AWAY_AFTER_MS);
    startHomeAway("two", { main: true });
    assert.deepEqual(homeAwayStory(), {
      away: false,
      backAt: T + HOME_AWAY_AFTER_MS,
      since: T + HOME_AWAY_AFTER_MS,
    });
    assert.equal(fake.store.size, 2);
  });

  it("hears another window's input through what it keeps", () => {
    startHomeAway("one", { main: true });
    mock.timers.tick(HOME_AWAY_AFTER_MS);
    assert.equal(homeAwayStory()?.away, true);
    const at = Date.now();
    fake.win.dispatchEvent(
      Object.assign(new Event("storage"), {
        key,
        newValue: JSON.stringify({ ...kept(), lastHere: at }),
      }),
    );
    assert.deepEqual(homeAwayStory(), { away: false, backAt: at, since: T });
  });

  it("another window keeps only the time, and tells no story", () => {
    fake.store.set(
      key,
      JSON.stringify({ lastHere: T, looked: true, since: T - 7 }),
    );
    startHomeAway("one", { main: false });
    assert.equal(homeAwayStory(), null);
    mock.timers.tick(2 * MINUTE);
    move();
    assert.deepEqual(kept(), {
      lastHere: T + 2 * MINUTE,
      looked: true,
      since: T - 7,
    });
    assert.equal(fake.counts.storage ?? 0, 0);
  });

  it("stopped, it hears nothing and leaves no listener", () => {
    const stop = startHomeAway("one", { main: true });
    stop();
    assert.equal(homeAwayStory(), null);
    for (const count of Object.values(fake.counts)) assert.equal(count, 0);
  });
});

describe("the story resets with the community (WP-69)", () => {
  it("is in resetCommunityState", async () => {
    const init = await readFile(
      new URL("../communities/useCommunityInit.ts", import.meta.url),
      "utf8",
    );
    const start = init.indexOf("function resetCommunityState(");
    const body = init.slice(start, init.indexOf("\n}\n", start));
    assert.match(body, /\bresetHomeAway\(\);/);
    assert.match(
      init,
      /import \{ resetHomeAway \} from "@\/features\/dashboard\/homeAway";/,
    );
  });
});
