import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  COPY_DIR,
  checkCopy,
  FILES,
} from "../../../../scripts/mnemos-mind-copy.mjs";
import { cellOfMemory, drawingWords, firstLine } from "./drawingShape.ts";
import {
  answerFeed,
  kindOf,
  lifeForFrame,
  nothingToDraw,
  REFUSED,
  recalledOf,
  sameReading,
} from "./mindFeed.ts";
import { mindNumbers } from "./mindLine.ts";
import {
  coloursOf,
  DAY_OPEN,
  DAY_TRIM,
  inkCss,
  inkOnPaper,
  isDay,
  lightFor,
  MindFrame,
  memoryStorage,
  NIGHT_OPEN,
  openLight,
  PAGE_BLOOM,
  placeCss,
  printed,
} from "./mindFrame.ts";
import {
  BAKED_HUE,
  BAKED_MASS,
  burnChroma,
  burnLightness,
  CELL_INKS,
  colourTravelled,
  dayGrade,
  discColour,
  FIRE_SHARE,
  discLightness,
  gradeOf,
  INK_KEY,
  innerAmount,
  litBurn,
  litGain,
  litShare,
  massGrade,
  NIGHT_MASS,
  OPEN_L,
  nightGrade,
  printWeight,
  oklab,
  readInk,
  swatchOf,
  TIE_L,
  tieKeep,
  trimOf,
  writeInk,
} from "./mindInk.ts";
import {
  defaultInk,
  discPaint,
  FOLLOW_TAU,
  followed,
  followStep,
  inkAt,
  MAGNET_PX,
  NAMES,
  nameOf,
  pointOf,
  stepDisc,
  stepped,
  wordsOf,
} from "./mindWheel.ts";

// ── the copy (WP-50, Decided 1) ──────────────────────────────────────

test("the copy is Mnemos's own files, unchanged, with its notice", () => {
  assert.deepEqual(checkCopy(), []);
  assert.ok(FILES.includes("mind/index.html"));
  assert.ok(FILES.includes("shared/herbarium/specimen.js"));
});

test("a changed, missing or extra file is caught", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mnemos-mind-"));
  try {
    cpSync(COPY_DIR, dir, { recursive: true });
    writeFileSync(path.join(dir, "engine/post.js"), "// changed\n", {
      flag: "a",
    });
    writeFileSync(path.join(dir, "mind/extra.js"), "export {};\n");
    rmSync(path.join(dir, "NOTICE"));
    const problems = checkCopy(dir);
    assert.ok(problems.includes("changed: engine/post.js"), problems);
    assert.ok(problems.includes("not part of the copy: mind/extra.js"));
    assert.ok(problems.includes("no NOTICE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the feed (Decided 2) ─────────────────────────────────────────────

const root = new URL("http://app.test/mnemos-mind/");
const at = (p) => new URL(p, "http://app.test/mnemos-mind/mind/index.html");

function holdings() {
  const asked = [];
  return {
    asked,
    life: {
      made: "2026-11-20T08:00:00Z",
      identity: { agentId: "heron", name: "Heron" },
      studio: [
        { path: "a.png", bytes: 1, at: null, picture: "data/studio/a.png" },
      ],
      memory: { states: { active: 2, dormant: 0, archived: 0 }, version: "v1" },
    },
    memories: {
      version: "v1",
      memories: [{ id: "m1" }, { id: "m2" }],
      recalled: ["m1"],
    },
    pulse: async (since) => {
      asked.push(since);
      return { now: "2026-11-20T08:00:01Z", events: [] };
    },
  };
}

test("each of the page's requests is known by what it is", () => {
  assert.equal(kindOf(at("../data/life.json"), root), "life");
  assert.equal(kindOf(at("../data/memories.json"), root), "memories");
  assert.equal(kindOf(at("../data/pulse.json?since=x"), root), "pulse");
  assert.equal(kindOf(at("../data/search.json?q=tide"), root), "search");
  assert.equal(kindOf(at("../act"), root), "act");
  assert.equal(kindOf(at("../data/studio/a.png"), root), "other");
  assert.equal(
    kindOf(new URL("https://example.com/data/life.json"), root),
    "other",
  );
});

test("life and memories are answered from what the place holds", async () => {
  const h = holdings();
  const life = await answerFeed(at("../data/life.json"), "GET", root, h);
  assert.equal(life.answered, "memory");
  assert.equal(life.status, 200);
  assert.equal(life.body.identity.name, "Heron");
  // No picture is addressed: the page would load them for its hidden paper.
  assert.equal(life.body.studio[0].picture, null);
  assert.equal(h.life.studio[0].picture, "data/studio/a.png");
  const mem = await answerFeed(at("../data/memories.json"), "GET", root, h);
  assert.equal(mem.answered, "memory");
  assert.deepEqual(mem.body, {
    version: "v1",
    made: "2026-11-20T08:00:00Z",
    memories: [{ id: "m1" }, { id: "m2" }],
    recalled: [],
  });
});

test("the engine's recall log is handed on whole, when the place read it", async () => {
  const h = holdings();
  const log = [
    ["m1", "2026-11-20T07:00:00Z"],
    ["m2", "2026-11-20T07:00:02Z"],
  ];
  h.memories = { ...h.memories, recalledLog: log };
  const mem = await answerFeed(at("../data/memories.json"), "GET", root, h);
  assert.deepEqual(mem.body.recalled, log);
  assert.deepEqual(recalledOf({ memories: [] }), []);
  assert.deepEqual(recalledOf({ recalledLog: "no" }), []);
  assert.deepEqual(
    recalledOf({ recalledLog: [["m1", "t"], ["m2"], [3, "t"], null] }),
    [["m1", "t"]],
  );
});

test("what comes to mind is asked through the session, since a moment", async () => {
  const h = holdings();
  const first = await answerFeed(at("../data/pulse.json"), "GET", root, h);
  const next = await answerFeed(
    at("../data/pulse.json?since=2026-11-20T07:59:57.000Z"),
    "GET",
    root,
    h,
  );
  assert.equal(first.answered, "memory");
  assert.equal(next.answered, "memory");
  assert.deepEqual(h.asked, [null, "2026-11-20T07:59:57.000Z"]);
  const silent = { ...h, pulse: async () => null };
  const none = await answerFeed(at("../data/pulse.json"), "GET", root, silent);
  assert.equal(none.answered, "refused");
  assert.equal(none.status, 503);
});

test("its writes are always refused, and its search is off", async () => {
  const h = holdings();
  for (const method of ["POST", "GET"]) {
    const act = await answerFeed(at("../act"), method, root, h);
    assert.equal(act.answered, "refused");
    assert.equal(act.status, 403);
    assert.equal(act.body.error, REFUSED.act);
  }
  const search = await answerFeed(
    at("../data/search.json?q=tide"),
    "GET",
    root,
    h,
  );
  assert.equal(search.answered, "refused");
  assert.deepEqual(search.body.results, []);
  const other = await answerFeed(at("../data/studio/a.png"), "GET", root, h);
  assert.equal(other.answered, "refused");
  assert.equal(other.status, 404);
  const post = await answerFeed(at("../data/life.json"), "POST", root, h);
  assert.equal(post.answered, "refused");
  assert.deepEqual(h.asked, []);
});

test("once the section has gone, the frame is given nothing", async () => {
  for (const p of [
    "../data/life.json",
    "../data/memories.json",
    "../data/pulse.json",
  ]) {
    const answer = await answerFeed(at(p), "GET", root, null);
    assert.equal(answer.answered, "refused");
    assert.equal(answer.status, 503);
  }
});

// ── teardown under the words rule (Decided 5) ────────────────────────

function fakeDom() {
  const listeners = new Map();
  const blank = { readyState: "complete" };
  const frame = {
    dataset: {},
    removed: false,
    src: "",
    contentDocument: blank,
    contentWindow: { location: { href: "about:blank" } },
    remove() {
      this.removed = true;
    },
  };
  globalThis.document = { createElement: () => frame };
  globalThis.window = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  return { frame, listeners };
}

test("the frame is destroyed, not hidden: its element, its timers, its listener", async () => {
  const { frame, listeners } = fakeDom();
  const host = { append: () => {} };
  const states = [];
  const made = new MindFrame(host, {
    holdings: () => null,
    light: {
      floor: [0, 0, 0],
      fire: [1, 1, 1],
      pulse: [0, 0, 1],
      floorCss: "rgb(0 0 0)",
      primaryCss: "rgb(230 230 230)",
      secondaryCss: "rgb(128 128 128)",
      grade: [1, 1, 1],
      exposure: 1,
      bloom: 1,
      trim: 1,
      invert: false,
      open: { read: 0.3, others: 0.6 },
    },
    ids: () => [],
    onState: (s) => states.push(s),
    onPick: () => {},
    onLetGo: () => {},
    onHover: () => {},
    shown: true,
  });
  assert.equal(frame.src, "/mnemos-mind/mind/index.html?behind");
  assert.ok(listeners.has("message"));
  made.destroy();
  made.destroy();
  assert.equal(frame.removed, true);
  assert.equal(listeners.has("message"), false);
  await new Promise((done) => setTimeout(done, 20));
  // Nothing it started speaks after it has gone.
  assert.deepEqual(states, []);
  delete globalThis.document;
  delete globalThis.window;
});

// ── shown and not (review, 2) ────────────────────────────────────────

const LIGHT = {
  floor: [0, 0, 0],
  fire: [1, 1, 1],
  pulse: [0, 0, 1],
  floorCss: "rgb(0 0 0)",
  primaryCss: "rgb(230 230 230)",
  secondaryCss: "rgb(128 128 128)",
  grade: [1, 1, 1],
  exposure: 1,
  bloom: 1,
  trim: 1,
  invert: false,
  open: { read: 0.3, others: 0.6 },
};

/** A frame whose page commits: its window and document, as far as the
 *  frame touches them before the page's script runs. */
function committingDom() {
  const { frame } = fakeDom();
  const ran = [];
  const events = [];
  class FakeDocument {
    get hidden() {
      return false;
    }
    get visibilityState() {
      return "visible";
    }
  }
  const doc = Object.assign(Object.create(FakeDocument.prototype), {
    readyState: "loading",
    head: { append() {} },
    createElement: () => ({ dataset: {} }),
    addEventListener() {},
    dispatchEvent: (event) => events.push(event.type),
  });
  class FakeWorker {
    constructor(url) {
      this.url = String(url);
    }
  }
  const win = {
    location: { href: "http://app.test/mnemos-mind/mind/index.html?behind" },
    navigator: {},
    Request,
    Response,
    DOMException,
    Event,
    Worker: FakeWorker,
    structuredClone,
    Document: FakeDocument,
    requestAnimationFrame: (run) => ran.push(run),
    cancelAnimationFrame() {},
    addEventListener() {},
    document: doc,
  };
  return {
    frame,
    win,
    doc,
    ran,
    events,
    commit() {
      frame.contentDocument = doc;
      frame.contentWindow = win;
    },
  };
}

async function startedFrame(asked) {
  const dom = committingDom();
  const made = new MindFrame(
    { append() {} },
    {
      holdings: () => {
        asked.push("read");
        return holdings();
      },
      light: LIGHT,
      ids: () => [],
      onState() {},
      onPick() {},
      onLetGo() {},
      onHover() {},
      shown: true,
    },
  );
  dom.commit();
  await new Promise((done) => setTimeout(done, 10));
  return { made, ...dom };
}

const settled = (promise, ms = 30) =>
  Promise.race([
    promise.then(() => "answered"),
    new Promise((done) => setTimeout(() => done("waiting"), ms)),
  ]);

test("not shown, it draws nothing and asks nothing; shown again, it goes on as it was", async () => {
  const asked = [];
  const { made, frame, win, doc, ran, events } = await startedFrame(asked);
  try {
    assert.equal(made.fedInTime, true);
    win.requestAnimationFrame(() => {});
    assert.equal(ran.length, 1);

    made.setShown(false);
    assert.equal(frame.dataset.shown, "false");
    assert.equal(doc.hidden, true);
    assert.equal(doc.visibilityState, "hidden");
    assert.deepEqual(events, ["visibilitychange"]);
    // Its frames wait, and so does what it asks.
    win.requestAnimationFrame(() => {});
    assert.equal(ran.length, 1);
    const life = win.fetch("http://app.test/mnemos-mind/data/life.json");
    assert.equal(await settled(life), "waiting");
    assert.deepEqual(asked, []);

    made.setShown(true);
    assert.equal(doc.hidden, false);
    assert.deepEqual(events, ["visibilitychange", "visibilitychange"]);
    assert.equal(ran.length, 2);
    const answer = await life;
    assert.equal(answer.status, 200);
    assert.equal((await answer.json()).identity.name, "Heron");
    assert.deepEqual(asked, ["read"]);
    // The same frame: nothing was let go, nothing made again.
    assert.equal(frame.removed, false);
  } finally {
    made.destroy();
  }
});

test("gone while not shown, what it was asking is answered with nothing", async () => {
  const asked = [];
  const { made, win } = await startedFrame(asked);
  made.setShown(false);
  const pending = win.fetch("http://app.test/mnemos-mind/data/memories.json");
  made.destroy();
  const answer = await pending;
  assert.equal(answer.status, 503);
  assert.deepEqual(asked, []);
});

test("nothing of a mind is kept: storage in memory, no IndexedDB, no keeper", async () => {
  const { made, win, doc } = await startedFrame([]);
  try {
    win.localStorage.setItem("mnemos.mind.budget.v3", "2400000");
    assert.equal(win.localStorage.getItem("mnemos.mind.budget.v3"), "2400000");
    assert.equal(win.localStorage.length, 1);
    assert.equal(win.sessionStorage.getItem("mnemos.mind.budget.v3"), null);
    assert.throws(() => win.indexedDB.open("mnemos-mind", 1), {
      name: "SecurityError",
    });
    await assert.rejects(win.caches.open("x"));
    doc.cookie = "kept=1";
    assert.equal(doc.cookie, "");
    const drawing = new ArrayBuffer(64);
    const keeper = new win.Worker(
      new URL("./keep.js", "http://app.test/mnemos-mind/mind/mind.js"),
    );
    keeper.postMessage({ record: { out: { data: drawing } } }, [drawing]);
    // Handed over and let go: the page holds none of it after.
    assert.equal(drawing.byteLength, 0);
    const builder = new win.Worker("./build.js", { type: "module" });
    assert.equal(builder.url, "./build.js");
  } finally {
    made.destroy();
  }
});

test("a storage in memory behaves as a Storage", () => {
  const store = memoryStorage();
  store.setItem("a", 1);
  store.setItem("b", "two");
  assert.equal(store.getItem("a"), "1");
  assert.equal(store.key(1), "b");
  store.removeItem("a");
  assert.equal(store.length, 1);
  store.clear();
  assert.equal(store.getItem("b"), null);
});

// ── the light (Decided 3) ─────────────────────────────────────────────

test("ink on paper is its own inverse, and keeps greys grey", () => {
  for (const c of [
    [0.1, 0.1, 0.1],
    [0.43, 0.58, 0.79],
    [0.95, 0.95, 0.95],
  ]) {
    const back = inkOnPaper(inkOnPaper(c));
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(back[k] - c[k]) < 1e-9);
  }
  const grey = inkOnPaper([0.2, 0.2, 0.2]);
  for (const v of grey) assert.ok(Math.abs(v - 0.8) < 1e-9);
});

/** The place's colours as `coloursOf` reads them: the one card, the page's
 *  ink, and no signal of its own (so the place's default blue), on a
 *  document with a canvas that reads back what it is given. */
function onCard(card, text) {
  const style = (v) => ({
    color: text,
    backgroundColor: v,
    getPropertyValue: () => "",
  });
  const cardEl = { style: style(card) };
  globalThis.document = {
    querySelector: (q) => (q === "[data-luca-one-card]" ? cardEl : null),
    createElement: () => ({
      getContext: () => ({
        _v: "#000000",
        set fillStyle(v) {
          this._v = v;
        },
        get fillStyle() {
          return this._v;
        },
      }),
    }),
  };
  globalThis.getComputedStyle = (el) => el.style;
  return { style: style("rgba(0, 0, 0, 0)") };
}
function offCard() {
  delete globalThis.document;
  delete globalThis.getComputedStyle;
}
const near = (a, b, d = 1e-9) =>
  a.every((v, k) => Math.abs(v - b[k]) < d) || assert.deepEqual(a, b);
const oklabOf = (srgb) => oklab(srgb.map((v) => lin(v)));
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const BLUE = [0x6d / 255, 0x93 / 255, 0xc9 / 255];
const NIGHT = {
  card: [10 / 255, 10 / 255, 12 / 255],
  text: [230 / 255, 230 / 255, 230 / 255],
  blue: BLUE,
  second: [150 / 255, 150 / 255, 150 / 255],
};
const DAY = {
  card: [250 / 255, 250 / 255, 248 / 255],
  text: [20 / 255, 22 / 255, 26 / 255],
  blue: BLUE,
  second: [100 / 255, 100 / 255, 100 / 255],
};
const DAY_GRADE = [1.131, 1.015, 0.792];

test("the place's colours are read from its card and its ink", () => {
  try {
    const c = coloursOf(onCard("rgb(250, 250, 248)", "rgb(20, 22, 26)"));
    near(c.card, DAY.card);
    near(c.text, DAY.text);
    near(c.blue, BLUE);
    near(c.second, DAY.text);
    assert.equal(isDay(c), true);
    assert.equal(isDay(NIGHT), false);
  } finally {
    offCard();
  }
});

test("with no ink, night is the page as it is and day is as committed", () => {
  const night = lightFor(NIGHT);
  assert.equal(night.invert, false);
  assert.deepEqual(night.grade, [1, 1, 1]);
  assert.equal(night.exposure, 1);
  assert.equal(night.bloom, 1);
  assert.equal(night.trim, 1);
  near(night.fire, NIGHT.text.map(lin));
  const day = lightFor(DAY);
  assert.equal(day.invert, true);
  assert.deepEqual(day.grade, DAY_GRADE);
  assert.equal(day.exposure, 6);
  assert.equal(day.bloom, 0.35);
  assert.equal(day.trim, 0.4);
  near(
    day.fire,
    [0.3, 0.3, 1].map((v, k) => lin(v) / DAY_GRADE[k]),
  );
});

test("the day trim is the stylesheet's saturate, and the fallback bloom is the engine's", () => {
  const css = readFileSync(
    new URL("./mnemos-mind.css", import.meta.url),
    "utf8",
  );
  const trim = css.match(/saturate\(var\(--mind-trim,\s*([\d.]+)\)\)/);
  assert.ok(trim, "the flip names its trim");
  assert.equal(Number(trim[1]), DAY_TRIM);
  const post = readFileSync(
    new URL("../../../../public/mnemos-mind/engine/post.js", import.meta.url),
    "utf8",
  );
  const bloom = post.match(/finish\(\{[^}]*\bbloom = ([\d.]+)/);
  assert.ok(bloom, "the engine's finish names its bloom");
  assert.equal(Number(bloom[1]), PAGE_BLOOM);
});

test("the lit parts stay the place's blue below 0.45 and are the ink above 0.65", () => {
  assert.equal(litShare(0), 0);
  assert.equal(litShare(0.45), 0);
  assert.equal(litShare(0.65), 1);
  assert.equal(litShare(1), 1);
  let was = 0;
  for (let a = 0; a <= 1.0001; a += 0.01) {
    const s = litShare(a);
    assert.ok(s >= was, `rises at ${a}`);
    was = s;
  }
  const burns = (light) => light.fire.map((v, k) => v * light.grade[k]);
  const gained = litBurn(BLUE.map(lin), NIGHT.text.map(lin));
  for (const h of [60, 200, 260]) {
    // by night: the place's blue, as light as the ink burns; then the ink
    near(burns(lightFor(NIGHT, { h, a: 0.4 })), gained, 1e-5);
    near(burns(lightFor(NIGHT, { h, a: 0.7 })), NIGHT.text.map(lin), 1e-6);
    // by day: the day's blue, then the page's ink as the trim prints it
    near(burns(lightFor(DAY, { h, a: 0.4 })), [0.3, 0.3, 1].map(lin), 1e-6);
    const high = lightFor(DAY, { h, a: 0.7 });
    near(burns(high), printed(DAY.text, high.trim).map(lin), 1e-6);
  }
});

test("by night a lit part in the place's blue burns as light as the ink, a lighter blue still blue", () => {
  const ink = NIGHT.text.map(lin);
  const blue = BLUE.map(lin);
  // the ink itself needs nothing
  assert.equal(litGain(ink, ink), 1);
  // the blue is raised until it burns as light as the ink, and keeps its hue
  const g = litGain(blue, ink);
  assert.ok(g > 1, String(g));
  const raised = blue.map((v) => v * g);
  assert.ok(Math.abs(burnLightness(raised) - burnLightness(ink)) < 1e-6);
  const hueOf = (c) => {
    const l = oklab(c);
    return (Math.atan2(l[2], l[1]) * 180) / Math.PI;
  };
  assert.ok(Math.abs(hueOf(raised) - hueOf(blue)) < 1e-6);
  // a lit colour already as light is left alone, a lighter one is lowered
  const bright = ink.map((v) => v * 2);
  assert.ok(litGain(bright, ink) < 1);
  // what a lit part burns: as light as the ink, and the blue's own hue and
  // chroma kept through the last pass's curve; the ink itself as it is
  const burn = litBurn(blue, ink);
  assert.ok(Math.abs(burnLightness(burn) - burnLightness(ink)) < 1e-6);
  const blueLab = oklab(blue);
  // as the engine mixes a lit part: four fifths fire (tissue.js)
  const tissue = readFileSync(
    new URL("../../../../public/mnemos-mind/engine/tissue.js", import.meta.url),
    "utf8",
  );
  assert.match(tissue, /mix\(base, u_fire, 0\.8 \* lit\)/);
  assert.equal(FIRE_SHARE, 0.8);
  assert.ok(
    Math.abs(
      burnChroma(burn) - Math.hypot(blueLab[1], blueLab[2]) / FIRE_SHARE,
    ) < 1e-4,
    String(burnChroma(burn)),
  );
  assert.ok(Math.abs(hueOf(burn) - hueOf(blue)) < 1, String(hueOf(burn)));
  assert.equal(litBurn(ink, ink), ink);
  // at every amount by night the lit parts burn as light as the ink; by day
  // and in Default nothing is raised
  const burns = (light) => light.fire.map((v, k) => v * light.grade[k]);
  for (const h of [0, 60, 200, 260])
    for (const a of [0, 0.3, 0.55, 1])
      assert.ok(
        Math.abs(
          burnLightness(burns(lightFor(NIGHT, { h, a }))) - burnLightness(ink),
        ) < 1e-6,
        `${h} ${a}`,
      );
  near(lightFor(NIGHT).fire, ink);
  near(burns(lightFor(DAY, { h: 200, a: 0.3 })), [0.3, 0.3, 1].map(lin), 1e-6);
});

test("by night at no colour the mass renders neutral, nuclei included", () => {
  // the parts' inks are the page's own, as its build lays them
  const build = readFileSync(
    new URL("../../../../public/mnemos-mind/mind/build.js", import.meta.url),
    "utf8",
  );
  const part = (name) =>
    JSON.parse(build.match(new RegExp(`${name}: (\\[[^\\]]+\\])`))[1]);
  assert.deepEqual(CELL_INKS, [
    part("skin"),
    part("nucleus"),
    part("dendrite"),
  ]);
  // a memory's parts counted once each, mixed in OKLab
  const labs = CELL_INKS.map((c) => oklab(c));
  near(
    oklab(NIGHT_MASS),
    [0, 1, 2].map((k) => labs.reduce((s, l) => s + l[k], 0) / 3),
    1e-6,
  );
  // at amount 0 that mix is turned white, at every hue
  for (let h = 0; h < 360; h += 45) {
    const lit = NIGHT_MASS.map((v, k) => v * nightGrade({ h, a: 0 })[k]);
    near(lit, [lit[0], lit[0], lit[0]], 1e-6);
  }
  // no part is left as warm as the nucleus was under the baked mass's white
  const chroma = (c) => Math.hypot(oklab(c)[1], oklab(c)[2]);
  const before = massGrade({ h: 0, a: 0 });
  const after = nightGrade({ h: 0, a: 0 });
  const nucleus = CELL_INKS[1];
  assert.ok(
    chroma(nucleus.map((v, k) => v * after[k])) <
      chroma(nucleus.map((v, k) => v * before[k])) / 1.5,
  );
  // at full, the baked blue at its own hue is still the page's own
  near(nightGrade({ h: BAKED_HUE, a: 1 }), [1, 1, 1], 1e-6);
});

test("the amount set is the share of the colour seen, per hue, in both themes", () => {
  for (const day of [false, true])
    for (let h = 0; h < 360; h += 15) {
      assert.equal(innerAmount(h, 0, day), 0);
      assert.equal(innerAmount(h, 1, day), 1);
      assert.equal(colourTravelled(h, 0, day), 0);
      const full = colourTravelled(h, 1, day);
      let was = 0;
      for (let k = 1; k < 20; k++) {
        const seen = k / 20;
        const inner = innerAmount(h, seen, day);
        assert.ok(inner > was && inner < 1, `${day} ${h} ${seen}: ${inner}`);
        was = inner;
        // the colour has travelled that share of its way from the ink to
        // the full colour, lightness and colour both
        assert.ok(
          Math.abs(colourTravelled(h, inner, day) / full - seen) < 0.01,
          `${day} ${h} ${seen}`,
        );
      }
      // nothing jumps: the first twentieth of the amount moves the inner
      // amount by little more than its share, at every hue
      assert.ok(innerAmount(h, 0.05, day) < 0.15, `${day} ${h} first step`);
    }
  // Default is untouched; the grade and the trim at the ends are the ends'
  assert.deepEqual(gradeOf(null, false), [1, 1, 1]);
  assert.deepEqual(gradeOf(null, true), DAY_GRADE);
  near(gradeOf({ h: 30, a: 1 }, false), nightGrade({ h: 30, a: 1 }), 1e-12);
  near(gradeOf({ h: 30, a: 1 }, true), dayGrade(30), 1e-12);
  // the wheel shows what the mind will be: its swatch is painted at the
  // amount set, through the same curve
  for (const day of [false, true])
    for (const h of [30, 210]) {
      const ink = swatchOf({ h: 0, a: 0 }, day);
      const step = (a) => {
        const c = oklabOf(swatchOf({ h, a }, day));
        const o = oklabOf(ink);
        return Math.hypot(c[1] - o[1], c[2] - o[2]);
      };
      // painted through the same curve: the swatch moves away from the ink
      // at every quarter, as the mind's colour does
      let was = 0;
      for (const a of [0.25, 0.5, 0.75, 1]) {
        assert.ok(step(a) > was, `${day} ${h} ${a}`);
        was = step(a);
      }
    }
});

test("by day the ink's weight moves straight from Default's to the colour's as the amount rises", () => {
  const from = printWeight(gradeOf(null, true));
  for (let h = 0; h < 360; h += 15) {
    const to = printWeight(dayGrade(h));
    let was = from;
    for (let k = 1; k <= 20; k++) {
      const a = k / 20;
      const w = printWeight(gradeOf({ h, a }, true));
      // never heavier and then lighter: each step goes the same way as the
      // whole drag, and lands on the straight line between the ends
      assert.ok((w - was) * (to - from) >= -1e-6, `${h} ${a}`);
      const inner = innerAmount(h, a, true);
      assert.ok(Math.abs(w - (from + (to - from) * inner)) < 2e-4, `${h} ${a}`);
      was = w;
    }
  }
  // Ink itself is Default's grade, exactly
  assert.deepEqual(gradeOf({ h: 200, a: 0 }, true), gradeOf(null, true));
});

test("what is handed in by day lands where it says, through the flip at any trim", () => {
  // the frame's CSS: invert(1) hue-rotate(180deg) saturate(trim)
  const flip = (c, trim) => {
    const ink = inkOnPaper(c);
    const y = 0.213 * ink[0] + 0.715 * ink[1] + 0.072 * ink[2];
    return ink.map((v) => Math.max(0, Math.min(1, y + (v - y) * trim)));
  };
  for (const trim of [0.4, 0.55, 0.7, 0.85, 1])
    for (const c of [
      [0.2, 0.22, 0.26],
      [0.45, 0.5, 0.55],
      [0.5, 0.45, 0.42],
      [0.96, 0.96, 0.95],
    ])
      near(flip(printed(c, trim), trim), c, 1e-9);
});

test("the mass's colour keeps its light, and the baked blue at full is the page's own", () => {
  const Y = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const bakedY = Y(BAKED_MASS);
  for (let h = 0; h < 360; h += 15)
    for (const a of [0, 0.5, 1]) {
      const g = massGrade({ h, a });
      assert.ok(
        Math.abs(Y(BAKED_MASS.map((m, k) => m * g[k])) - bakedY) < 1e-9,
        `${h} ${a}`,
      );
    }
  near(massGrade({ h: BAKED_HUE, a: 1 }), [1, 1, 1], 1e-6);
});

test("by day, amount 0 is the day's own grade and trim at any hue; amount 1 is no trim", () => {
  for (let h = 0; h < 360; h += 30) {
    assert.deepEqual(gradeOf({ h, a: 0 }, true), DAY_GRADE);
    assert.equal(trimOf({ h, a: 0 }, true), 0.4);
    const none = lightFor(DAY, { h, a: 0 });
    assert.deepEqual(none.grade, DAY_GRADE);
    assert.equal(none.trim, 0.4);
    assert.equal(trimOf({ h, a: 1 }, true), 1);
    assert.equal(lightFor(DAY, { h, a: 1 }).trim, 1);
  }
  assert.equal(trimOf({ h: 0, a: 1 }, false), 1);
});

test("the follow settles on Default as Default's own light, exactly", () => {
  for (const [colours, day] of [
    [NIGHT, false],
    [DAY, true],
  ]) {
    let shown = { h: 60, a: 0.8 };
    let step = { ink: shown, settled: false };
    for (let k = 0; k < 120 && !step.settled; k++) {
      step = followStep(shown, null, day, 0.016);
      shown = step.ink;
    }
    assert.equal(step.settled, true);
    assert.equal(step.ink, null);
    assert.deepEqual(lightFor(colours, step.ink), lightFor(colours));
    // a step back in time is none; Reduce Motion is at once
    assert.deepEqual(
      followStep({ h: 10, a: 1 }, { h: 200, a: 1 }, day, -1).ink,
      {
        h: 10,
        a: 1,
      },
    );
    assert.deepEqual(followStep({ h: 10, a: 1 }, null, day, 0.016, 0), {
      ink: null,
      settled: true,
    });
  }
});

test("by day every hue prints the same weight of ink", () => {
  const w = [];
  for (let h = 0; h < 360; h += 10) w.push(printWeight(dayGrade(h)));
  const mean = w.reduce((a, b) => a + b) / w.length;
  for (const [k, v] of w.entries())
    assert.ok(
      Math.abs(v - mean) < 0.002,
      `hue ${k * 10}: ${v} against ${mean}`,
    );
});

test("the open memory's light at its corners", () => {
  const as = { read: 1, others: 1 };
  assert.deepEqual(openLight(0.4, 0.2, 0.7, true, as), [0.4, 0.2, 0.7]);
  assert.deepEqual(
    openLight(0.4, 0.2, 0, false, { read: 0.3, others: 0.35 }),
    [0.4, 0.2, 0],
  );
  const dials = { read: 0.6, others: 0.35 };
  near(openLight(0.4, 0.2, 1, true, dials), [0.4, 0.2, 0.6]);
  near(openLight(0.4, 0.2, 0, true, dials), [0.14, 0.07, 0]);
  near(openLight(0.4, 0.2, 0.5, true, dials), [0.27, 0.135, 0.3]);
  near(openLight(0.4, 0.2, 1, true, { read: 0, others: 0 }), [0.4, 0.2, 0]);
  near(openLight(0.4, 0.2, 0, true, { read: 0, others: 0 }), [0, 0, 0]);
});

test("the open memory's dials are the picked ones, per theme; by night a colour's ties keep what burns as Default's", () => {
  assert.deepEqual(NIGHT_OPEN, { read: 0.3, others: 0.6 });
  assert.deepEqual(DAY_OPEN, { read: 0, others: 0.35 });
  assert.deepEqual(lightFor(NIGHT, null).open, NIGHT_OPEN);
  for (const ink of [null, { h: 60, a: 0.3 }, { h: 260, a: 1 }])
    assert.deepEqual(lightFor(DAY, ink).open, DAY_OPEN);
  // the ink on Default's mass keeps Default's share, exactly where it is
  const text = NIGHT.text.map(lin);
  assert.ok(Math.abs(tieKeep(text, [1, 1, 1], text, 0.6) - 0.6) < 1e-9);
  for (const ink of [
    { h: 0, a: 0 },
    { h: 200, a: 0.3 },
    { h: 260, a: 0.55 },
    { h: 60, a: 1 },
  ]) {
    const light = lightFor(NIGHT, ink);
    assert.equal(light.open.read, NIGHT_OPEN.read);
    // lit in the place's blue a tie burns brighter, so it keeps less; lit
    // in the page's ink it keeps about Default's share
    const keep = light.open.others;
    if (ink.a < 0.45)
      assert.ok(keep < 0.58 && keep > 0.45, `${ink.h} ${ink.a}`);
    else if (ink.a >= 1)
      assert.ok(Math.abs(keep - 0.6) < 0.02, `${ink.h} ${ink.a}`);
  }
  // and the open memory stands Default's 15.3 L* above the strongest tie,
  // read where Default's open and tie burn at their measured lightness
  assert.equal(Math.round((OPEN_L - TIE_L) * 10) / 10, 15.3);
  // as the engine is handed them: the memory being read keeps its light and
  // is thinned by the theme's share; every other cell keeps the theme's share
  near(openLight(0.5, 0.4, 1, true, NIGHT_OPEN), [0.5, 0.4, 0.3]);
  near(openLight(0.5, 0.4, 0, true, NIGHT_OPEN), [0.3, 0.24, 0]);
  near(openLight(0.5, 0.4, 1, true, DAY_OPEN), [0.5, 0.4, 0]);
  near(openLight(0.5, 0.4, 0, true, DAY_OPEN), [0.175, 0.14, 0]);
  // with nothing open the picture is the page's own
  assert.deepEqual(openLight(0.5, 0.4, 0, false, DAY_OPEN), [0.5, 0.4, 0]);
});

// ── the wheel (WP-87b, decisions 7 to 9) ─────────────────────────────

test("the disc is made in pieces ahead of the wheel, the same as at once", () => {
  for (const day of [false, true]) {
    const whole = discPaint(24, day);
    assert.equal(
      stepDisc(whole, () => false),
      true,
    );
    const pieces = discPaint(24, day);
    let slices = 0;
    while (!stepDisc(pieces, () => true)) slices++;
    // a piece is one hue of the table or one row of pixels
    assert.ok(slices >= 180 + 23, `${slices}`);
    assert.deepEqual(pieces.pixels, whole.pixels);
    // inside the rim every point is painted, outside it nothing is
    assert.equal(whole.pixels[(12 * 24 + 12) * 4 + 3], 255);
    assert.equal(whole.pixels[3], 0);
  }
});

test("a point on the disc is a hue by angle and an amount by distance, and back", () => {
  const was = { h: 120, a: 0.5 };
  const R = 84;
  near(Object.values(inkAt(84, 0, R, was)), [0, 1]);
  near(Object.values(inkAt(0, -42, R, was)), [90, 0.5]);
  near(Object.values(inkAt(-42, 0, R, was)), [180, 0.5]);
  near(Object.values(inkAt(0, 63, R, was)), [270, 0.75]);
  // beyond the rim is the rim
  assert.equal(inkAt(200, 0, R, was).a, 1);
  for (const ink of [
    { h: 0, a: 1 },
    { h: 37.5, a: 0.4 },
    { h: 212, a: 0.8 },
    { h: 359, a: 0.3 },
  ]) {
    const p = pointOf(ink, R);
    near(Object.values(inkAt(p.x, p.y, R, was)), [ink.h, ink.a], 1e-4);
  }
});

test("within 10px of the centre the knob settles on Ink, keeping its hue", () => {
  const was = { h: 212, a: 0.6 };
  assert.deepEqual(inkAt(0, 0, 84, was), { h: 212, a: 0 });
  assert.deepEqual(inkAt(MAGNET_PX * 0.6, -MAGNET_PX * 0.7, 84, was), {
    h: 212,
    a: 0,
  });
  assert.ok(inkAt(MAGNET_PX + 0.5, 0, 84, was).a > 0);
});

test("the keys: 5 degrees, 5 percent, Shift three times, Home to Ink", () => {
  const at = { h: 60, a: 0.6 };
  assert.deepEqual(stepped(at, "ArrowRight", false), { h: 65, a: 0.6 });
  assert.deepEqual(stepped(at, "ArrowLeft", false), { h: 55, a: 0.6 });
  assert.deepEqual(stepped(at, "ArrowRight", true), { h: 75, a: 0.6 });
  assert.deepEqual(stepped(at, "ArrowUp", false), { h: 60, a: 0.65 });
  assert.deepEqual(stepped(at, "ArrowDown", true), { h: 60, a: 0.45 });
  assert.deepEqual(stepped(at, "Home", false), { h: 60, a: 0 });
  assert.equal(stepped(at, "Escape", false), null);
  assert.equal(stepped(at, "a", false), null);
  // the hue goes round; the amount stops at its ends
  assert.equal(stepped({ h: 2, a: 1 }, "ArrowLeft", false).h, 357);
  assert.equal(stepped({ h: 358, a: 1 }, "ArrowRight", true).h, 13);
  assert.equal(stepped({ h: 0, a: 0.98 }, "ArrowUp", false).a, 1);
  assert.equal(stepped({ h: 0, a: 0.02 }, "ArrowDown", true).a, 0);
});

test("Default's knob is the baked blue by night and the centre by day", () => {
  assert.ok(Math.abs(BAKED_HUE - 274.97) < 0.05, String(BAKED_HUE));
  assert.equal(defaultInk(false).a, 1);
  assert.equal(defaultInk(true).a, 0);
  assert.ok(Math.abs(defaultInk(false).h - BAKED_HUE) < 1e-5);
});

test("twelve plain names round the wheel, and the caption's words", () => {
  assert.deepEqual(
    NAMES.map(([, n]) => n),
    [
      "Red",
      "Orange",
      "Amber",
      "Yellow",
      "Lime",
      "Green",
      "Teal",
      "Cyan",
      "Blue",
      "Indigo",
      "Violet",
      "Rose",
    ],
  );
  for (let k = 1; k < NAMES.length; k++)
    assert.ok(NAMES[k][0] > NAMES[k - 1][0]);
  for (const [from, n] of NAMES) {
    assert.equal(nameOf(from), n);
    assert.equal(nameOf(from + 360), n);
  }
  assert.equal(nameOf(0), "Rose");
  assert.equal(nameOf(BAKED_HUE), "Blue");
  assert.equal(wordsOf(null), "Default");
  assert.equal(wordsOf({ h: 75, a: 0.6 }), "Amber, 60%");
  assert.equal(wordsOf({ h: 75, a: 0 }), "Ink");
  assert.equal(wordsOf({ h: 75, a: 0.004 }), "Ink");
  assert.equal(wordsOf({ h: 210, a: 1 }), "Cyan, 100%");
});

test("the device's choice: two numbers or nothing; anything else is Default", () => {
  const store = memoryStorage();
  assert.equal(readInk(store), null);
  writeInk({ h: 372.25, a: 1.4 }, store);
  assert.deepEqual(JSON.parse(store.getItem(INK_KEY)), { h: 12.3, a: 1 });
  assert.deepEqual(Object.keys(JSON.parse(store.getItem(INK_KEY))), ["h", "a"]);
  assert.deepEqual(readInk(store), { h: 12.3, a: 1 });
  writeInk({ h: 60, a: 0.6 }, store);
  assert.deepEqual(readInk(store), { h: 60, a: 0.6 });
  writeInk(null, store);
  assert.equal(store.getItem(INK_KEY), null);
  assert.equal(readInk(store), null);
  for (const bad of [
    "",
    "nope",
    "null",
    "[]",
    "42",
    '{"h":"60","a":0.5}',
    '{"h":60}',
    '{"a":0.5}',
    '{"h":null,"a":0.5}',
  ]) {
    store.setItem(INK_KEY, bad);
    assert.equal(readInk(store), null, bad);
  }
  store.setItem(INK_KEY, '{"h":-30,"a":2}');
  assert.deepEqual(readInk(store), { h: 330, a: 1 });
  assert.equal(readInk(null), null);
  const refusing = {
    getItem() {
      throw new Error("refused");
    },
    setItem() {
      throw new Error("refused");
    },
    removeItem() {
      throw new Error("refused");
    },
  };
  assert.equal(readInk(refusing), null);
  writeInk({ h: 1, a: 1 }, refusing);
});

test("the wheel is drawn at one lightness per theme, in what the mind prints", () => {
  for (const day of [false, true]) {
    const L = discLightness(day);
    for (let h = 0; h < 360; h += 30)
      for (const a of [0, 0.5, 1]) {
        const c = discColour(h, a, day, L);
        assert.ok(
          c.every((v) => v >= 0 && v <= 1),
          `${day} ${h} ${a}`,
        );
        assert.ok(Math.abs(oklabOf(c)[0] - L) < 0.02, `${day} ${h} ${a}`);
      }
  }
  // a light tint by night, a deep shade by day
  assert.ok(discLightness(false) > 0.7, String(discLightness(false)));
  assert.ok(discLightness(true) < 0.45, String(discLightness(true)));
  // by day the yellow is an ochre: dark, still yellow
  const ochre = oklabOf(swatchOf({ h: 100, a: 1 }, true));
  const hue = (Math.atan2(ochre[2], ochre[1]) * 180) / Math.PI;
  assert.ok(ochre[0] < 0.6 && Math.abs(hue - 100) < 25, JSON.stringify(ochre));
  // Default's swatch is the Default picture's own: the baked blue at night
  const blue = oklabOf(swatchOf(null, false));
  const blueHue = (Math.atan2(blue[2], blue[1]) * 180) / Math.PI + 360;
  assert.ok(Math.abs(blueHue - BAKED_HUE) < 15, String(blueHue));
});

test("the page's floor and inks move as one rule", () => {
  assert.equal(
    inkCss({
      ...LIGHT,
      floorCss: "rgb(1 2 3)",
      primaryCss: "rgb(4 5 6)",
      secondaryCss: "rgb(7 8 9)",
    }),
    ":root{--floor:rgb(1 2 3);--app-ink-1:rgb(4 5 6);--app-ink-2:rgb(7 8 9)}",
  );
});

test("the picture follows the knob through OKLab, with its time constant", () => {
  const from = { h: 0, a: 1 };
  const to = { h: 180, a: 1 };
  // one time constant closes 1 - 1/e of the way, straight across the plane:
  // through the centre (grey), never round the hue circle, so it is already
  // past the centre, on the far side's hue
  const one = followed(from, to, FOLLOW_TAU);
  const x = 1 - 2 * (1 - Math.exp(-1));
  assert.ok(Math.abs(one.a - Math.abs(x)) < 1e-9, JSON.stringify(one));
  assert.ok(Math.abs(one.h - 180) < 1e-9, JSON.stringify(one));
  const half = followed(
    { h: 90, a: 1 },
    { h: 270, a: 1 },
    FOLLOW_TAU * Math.LN2,
  );
  assert.ok(half.a < 1e-6, "halfway across is the centre");
  // a quarter turn goes across the chord, so the amount dips on the way
  const q = followed({ h: 0, a: 1 }, { h: 90, a: 1 }, FOLLOW_TAU * Math.LN2);
  near([q.h, q.a], [45, Math.SQRT1_2], 1e-9);
  // reduced motion is immediate; a settled colour is the target exactly
  assert.deepEqual(followed(from, to, 0.016, 0), to);
  let at = from;
  for (let k = 0; k < 40; k++) at = followed(at, to, 0.016);
  assert.deepEqual(at, to);
  // about 50 ms: after 3 time constants, within 5% of the way
  let t = from;
  for (let k = 0; k < 9; k++) t = followed(t, { h: 0, a: 0 }, 0.0166);
  assert.ok(t.a < 0.06, String(t.a));
});

// ── the drawing (Decided 8) ──────────────────────────────────────────

const memory = (more = {}) => ({
  id: "m1",
  born: "2026-11-01T00:00:00Z",
  content: "The tide came in early.",
  impact: "",
  state: "active",
  author: "agent",
  acc: 0.6,
  lesson: false,
  recalls: 3,
  strength: 0.7,
  stability: 0.4,
  ties: [
    ["m2", "co_activated", 0.5, "2026-11-02T00:00:00Z", "agent", 1],
    ["m3", "supports", 0.8, "2026-11-03T00:00:00Z", "agent", 0],
  ],
  ...more,
});

test("one memory alone is one cell, a spine for each of its links", () => {
  const cell = cellOfMemory(memory());
  assert.equal(cell.inc.length, 2);
  assert.equal(cell.links, 2);
  assert.deepEqual(
    cell.inc.map((l) => [l.s, l.t, l.rel, l.w]),
    [
      [0, -1, "co_activated", 0.5],
      [-1, 0, "supports", 0.8],
    ],
  );
  assert.equal(cell.accessCount, 3);
  assert.equal(cell.accessibility, 0.6);
  const many = Array.from({ length: 80 }, (_, i) => [
    `x${i}`,
    i === 79 ? "distilled_into" : "co_activated",
    i / 100,
    null,
    "agent",
    1,
  ]);
  const crowded = cellOfMemory(memory({ ties: many }));
  assert.equal(crowded.links, 80);
  assert.equal(crowded.inc.length, 64);
  assert.equal(crowded.inc[0].rel, "distilled_into");
});

test("a memory is named by its first line", () => {
  assert.equal(
    firstLine("\n  The path along the sea wall\nmore"),
    "The path along the sea wall",
  );
  assert.equal(firstLine(""), "");
});

test("the drawing's words say what it shows", () => {
  assert.equal(
    drawingWords(memory()),
    "An experience, with 2 links, come back 3 times",
  );
  assert.equal(
    drawingWords(
      memory({ lesson: true, ties: [], recalls: 0, state: "dormant" }),
    ),
    "A lesson, tied to nothing yet, gone quiet",
  );
});

// ── an empty mind (WP-51, check 2) ───────────────────────────────────

test("an empty mind has nothing to draw; a mind with one memory awake does", () => {
  const book = (states, memories) => ({
    life: { memory: { states } },
    memories: { memories },
  });
  const none = { active: 0, dormant: 0, archived: 0 };
  assert.equal(
    nothingToDraw(book(none, []))?.("Heron"),
    "Heron has no memories yet, so there is nothing to draw.",
  );
  assert.equal(
    nothingToDraw(book({ ...none, archived: 2 }, []))?.("Heron"),
    "Heron has let every memory go, so there is nothing to draw.",
  );
  assert.equal(nothingToDraw(book({ ...none, dormant: 1 }, [])), null);
  // Counts the life didn't give: the memories read say there is one.
  assert.equal(
    nothingToDraw(book(none, [{ id: "m1", state: "active" }])),
    null,
  );
});

test("the frame is handed every reading that changed anything, and none that changed nothing", () => {
  const list = [
    { id: "a", recalls: 1 },
    { id: "b", recalls: 2 },
  ];
  const log = [["a", "2026-12-01T00:00:00Z"]];
  const held = { version: "v1", memories: list, recalledLog: log };
  // Read again, nothing changed: the place kept the very list (`keepSame`),
  // only the version moved: nothing is handed over.
  assert.equal(
    sameReading(held, { ...held, version: "v2", recalledLog: [...log] }),
    true,
  );
  // A count moved (a recall): a new list, handed over.
  const counted = {
    version: "v3",
    memories: [{ id: "a", recalls: 2 }, list[1]],
    recalledLog: [...log, ["a", "2026-12-02T00:00:00Z"]],
  };
  assert.equal(sameReading(held, counted), false);
  // The recall log alone moved: handed over too.
  assert.equal(
    sameReading(held, {
      ...held,
      recalledLog: [["a", "2026-12-02T00:00:00Z"]],
    }),
    false,
  );
  assert.equal(sameReading(held, held), true);
});

test("the frame's life says the memories are the version it was handed", async () => {
  const h = holdings();
  h.life = { ...h.life, memory: { ...h.life.memory, version: "v9" } };
  const life = await answerFeed(at("../data/life.json"), "GET", root, h);
  assert.equal(life.body.memory.version, "v1");
  assert.deepEqual(life.body.memory.states, h.life.memory.states);
  assert.equal(h.life.memory.version, "v9");
  assert.equal(lifeForFrame(h.life).memory.version, "v9");
});

// ── the mind owns its page (WP-87a) ──────────────────────────────────

test("the head's one line: the place's reach, then awake only when it differs", () => {
  const page = "3,191 memories awake · 17,498 links · since August 6";
  assert.equal(
    mindNumbers(3466, page),
    "3,466 memories, 3,191 awake · 17,498 links · since August 6",
  );
  assert.equal(
    mindNumbers(3191, page),
    "3,191 memories · 17,498 links · since August 6",
  );
  assert.equal(mindNumbers(1, "1 memory awake"), "1 memory");
  // A line the page words otherwise is its own, untouched.
  assert.equal(mindNumbers(10, "something else"), "something else");
});

test("the page's look follows the app's boxes, and the names wait for the picture", () => {
  assert.equal(placeCss(null, false), "");
  const css = placeCss(
    {
      left: 28.4,
      right: 75.6,
      head: { left: 28, top: 30, width: 600, height: 46.5 },
    },
    false,
  );
  assert.match(css, /--app-left:28px/);
  assert.match(css, /--app-right:76px/);
  assert.match(css, /--app-head-height:47px/);
  assert.doesNotMatch(css, /#regions/);
  assert.match(placeCss(null, true), /#regions\{opacity:1;visibility:visible/);
  // A memory picked that needs the strip's room: the strip fades away, at
  // once with Reduce Motion, and is back when it is let go.
  const quiet = placeCss(null, true, true);
  assert.match(
    quiet,
    /#recall\{opacity:0;visibility:hidden;transition:opacity \.16s/,
  );
  assert.match(
    quiet,
    /prefers-reduced-motion:reduce\)\{#recall\{transition:none\}/,
  );
  assert.doesNotMatch(placeCss(null, true, false), /#recall/);
});
