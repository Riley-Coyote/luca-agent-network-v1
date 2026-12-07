import assert from "node:assert/strict";
import test from "node:test";

import {
  bookOfNotebook,
  countsMoved,
  keepSame,
  LET_GO,
  loadMemories,
  NOTHING_LOADED,
  READ_AGAIN_EVERY_MS,
  readAgain,
  readerOfNotebook,
  readNow,
  refresh,
  unchanged,
} from "./notebookLoad.ts";
import {
  answers,
  givesNotebook,
  helloOf,
  lifeOf,
  memoryPageOf,
  summaryOf,
} from "./notebookShapes.ts";

/** A made-up newer engine: `n` memories in `version`, read in pages, with
 *  a summary whose token the test changes. Counts every request. */
/** What the engine's first page says was recalled (`export.py`): each time
 *  a memory came back, and when, oldest first. */
const RECALLED = [
  ["m2", "2026-11-18T03:00:00Z"],
  ["m5", "2026-11-19T03:10:00Z"],
  ["m2", "2026-11-20T01:30:00Z"],
];

function engine(n, version = "v1") {
  const state = {
    version,
    token: "t1",
    memories: Array.from({ length: n }, (_, i) => ({
      id: `m${i}`,
      content: `Made-up memory ${i}.`,
      state: i === 3 ? "dormant" : "active",
      author: "agent",
      born: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(),
      standing: i === 1,
      ties: [],
    })),
    asked: [],
    /** Called before a memories page is answered (to change it mid-way). */
    beforePage: null,
  };
  const life = () => ({
    journal: [{ id: "j1", at: "2026-11-19T10:00:00Z", text: "An entry." }],
    notes: [
      {
        id: "n1",
        at: "2026-11-19T11:00:00Z",
        text: "A note?",
        author: "agent",
        read: null,
      },
    ],
    beliefs: [{ text: "A belief.", confidence: 0.7, supports: ["m1"] }],
    handoffs: [{ text: "Carry this.", at: "2026-11-19T09:00:00Z" }],
    memory: {
      states: { active: n - 1, dormant: 1, archived: 0 },
      version: state.version,
      count: n,
    },
  });
  const ask = async (request) => {
    state.asked.push(
      request.command === "notebook"
        ? `${request.part}${request.part === "memories" ? `@${request.offset}` : ""}`
        : request.command,
    );
    if (request.command === "summary")
      return {
        kind: "summary",
        summary: {
          counts: { memories: n, journal: 1 },
          unread: 1,
          waiting: 0,
          change_token: state.token,
        },
      };
    if (request.part === "life")
      return {
        kind: "notebook",
        part: "life",
        document: life(),
        page: null,
        pictures: [],
      };
    if (request.part === "memories") {
      state.beforePage?.(request.offset);
      const slice = state.memories.slice(
        request.offset,
        request.offset + request.limit,
      );
      const end = request.offset + slice.length;
      return {
        kind: "notebook",
        part: "memories",
        document: {
          version: state.version,
          memories: slice,
          // The engine's own shape: each recall, `[id, when]`.
          ...(request.offset === 0 ? { recalled: RECALLED } : { recalled: [] }),
        },
        page: {
          offset: request.offset,
          limit: request.limit,
          total: state.memories.length,
          next: end < state.memories.length ? end : null,
        },
        pictures: [],
      };
    }
    throw new Error(`unexpected ${request.command}`);
  };
  return { state, ask };
}

test("memories come in pages of 500, following next", async () => {
  const { state, ask } = engine(1203);
  const all = await loadMemories(ask);
  assert.equal(all.memories.length, 1203);
  assert.equal(all.version, "v1");
  assert.deepEqual(all.recalled, ["m2", "m5", "m2"]);
  // Kept whole and untouched beside the ids, for The mind's recall track.
  assert.deepEqual(all.recalledLog, RECALLED);
  assert.deepEqual(state.asked, [
    "memories@0",
    "memories@500",
    "memories@1000",
  ]);
});

test("memories that change while being read are read again from the start", async () => {
  const { state, ask } = engine(1100);
  let once = true;
  state.beforePage = (offset) => {
    if (offset === 500 && once) {
      once = false;
      state.version = "v2";
      state.memories.push({ id: "m-new", content: "New.", state: "active" });
    }
  };
  const all = await loadMemories(ask);
  assert.equal(all.version, "v2");
  assert.equal(all.memories.length, 1101);
  assert.deepEqual(state.asked, [
    "memories@0",
    "memories@500",
    "memories@0",
    "memories@500",
    "memories@1000",
  ]);
  // Always changing: it gives up rather than show a mix of versions.
  let n = 0;
  state.beforePage = (offset) => {
    if (offset === 500) state.version = `v${3 + n++}`;
  };
  await assert.rejects(() => loadMemories(ask), /notebook_changing/);
});

test("the token loop reads the parts again only when the token changes", async () => {
  const { state, ask } = engine(12);
  let held = NOTHING_LOADED;
  let turn = await refresh(ask, held);
  assert.deepEqual(turn.fetched, ["summary", "life", "memories"]);
  held = turn.next;
  assert.equal(held.memories.memories.length, 12);
  // The same token: the summary only, everything else as it was; the very
  // same reading, so nothing that holds it sees a change.
  turn = await refresh(ask, held);
  assert.deepEqual(turn.fetched, ["summary"]);
  assert.equal(turn.next, held);
  assert.equal(turn.next.life, held.life);
  assert.equal(turn.next.memories, held.memories);
  held = turn.next;
  // A new token, the same memories: life again, the memories kept.
  state.token = "t2";
  turn = await refresh(ask, held);
  assert.deepEqual(turn.fetched, ["summary", "life"]);
  assert.equal(turn.next.memories, held.memories);
  held = turn.next;
  // A new token and a new version: the memories too.
  state.token = "t3";
  state.version = "v2";
  turn = await refresh(ask, held);
  assert.deepEqual(turn.fetched, ["summary", "life", "memories"]);
  assert.equal(turn.next.memories.version, "v2");
});

test("the rooms read the notebook the way they read the older interface", async () => {
  const { ask, state } = engine(8);
  const { next } = await refresh(ask, NOTHING_LOADED);
  const book = bookOfNotebook(next.life, next.memories, ask);
  state.asked = [];
  const facts = await book.facts();
  assert.deepEqual(facts.states, { active: 7, dormant: 1, archived: 0 });
  const page = await book.memories({ limit: 3, offset: 0 });
  assert.deepEqual(
    page.memories.map((m) => m.id),
    ["m0", "m1", "m2"],
  );
  const quiet = await book.memories({ state: "dormant", limit: 5, offset: 0 });
  assert.deepEqual(
    quiet.memories.map((m) => m.id),
    ["m3"],
  );
  assert.equal((await book.notes())[0].id, "n1");
  assert.equal((await book.journal(5))[0].id, "j1");
  assert.deepEqual(state.asked, [], "nothing asked of the engine");
  // The old reader's sections, from the notebook.
  const reader = readerOfNotebook(next.life, next.memories);
  assert.equal(reader.kind, "ready");
  assert.deepEqual(
    (await reader.read("standing")).map((i) => i.text),
    ["Made-up memory 1."],
  );
  assert.equal((await reader.read("beliefs"))[0].confidence, 0.7);
  assert.equal((await reader.counts()).handoffs, 1);
});

test("the notebook's shapes are guarded, forgivingly", () => {
  assert.equal(helloOf(null), null);
  assert.equal(helloOf({ commands: [] }), null, "no protocol, no hello");
  const hello = helloOf({
    protocol: 1,
    mnemos: "0.7.0",
    commands: ["notebook", "summary", 3],
    parts: ["life", "memories"],
  });
  assert.deepEqual(hello.commands, ["notebook", "summary"]);
  assert.equal(givesNotebook(hello), true);
  assert.equal(givesNotebook(null), false);
  assert.equal(answers(null, "memories"), true);
  assert.equal(answers(null, "hours"), false);

  const summary = summaryOf({
    counts: { memories: 3, states: { active: 3 }, journal: "x" },
    change_token: "abc",
  });
  assert.deepEqual(summary.counts, { memories: 3 });
  // The states come through on their own, numbers only.
  assert.deepEqual(summary.states, { active: 3 });
  assert.equal(summaryOf({ counts: { memories: 1 } }).states, undefined);
  assert.equal(summary.changeToken, "abc");
  assert.equal(summary.unread, 0);

  const page = memoryPageOf(
    {
      version: "v",
      memories: [
        {
          id: "a",
          content: "A.",
          state: "nonsense",
          ties: [["b", "supports", 0.5, null, "agent", 0], [3]],
        },
        { content: "no id" },
        "not a memory",
      ],
    },
    { next: 2 },
  );
  assert.deepEqual(
    page.memories.map((m) => [m.id, m.state, m.ties.length]),
    [["a", "active", 1]],
  );
  assert.equal(page.next, 2);

  const life = lifeOf({
    hours: [
      { id: "h1", kind: "mine", trail: { woke: ["a", 1] } },
      { kind: "no id" },
    ],
    notes: [
      { id: "n", author: "someone", text: "?" },
      { id: "n2", author: "agent", text: "Hi." },
    ],
    questions: {
      asked: [{ id: "q", prompt: "Why?" }],
      answered: [{ prompt: "Was it?", answer: "Yes." }],
      byKind: { lesson: 1, odd: "x" },
    },
    beliefs: [
      { text: "B.", history: [{ at: "2026-11-01", from: 0.5, to: 0.6 }] },
      { text: "" },
    ],
    shared: { rows: [{ id: "s", content: "S." }] },
  });
  assert.equal(life.hours.length, 1);
  assert.deepEqual(life.hours[0].trail, {
    woke: ["a"],
    waiting: [],
    reached: [],
  });
  assert.deepEqual(
    life.notes.map((n) => n.id),
    ["n2"],
  );
  assert.deepEqual(life.questions.byKind, { lesson: 1 });
  assert.equal(life.beliefs.length, 1);
  assert.equal(life.beliefs[0].history[0].to, 0.6);
  assert.equal(life.shared.rows[0].content, "S.");
  assert.equal(life.jev, null);
  assert.deepEqual(life.memory.states, { active: 0, dormant: 0, archived: 0 });
  // Additive feedback-nov28 fields default cleanly when omitted by v0.7.0.
  assert.equal(life.identity.agentName, "");
  assert.equal(life.hours[0].guarded, false);
});

test("lifeOf syncs feedback-nov28 additive fields forgivingly across old and new payloads", () => {
  const older = lifeOf({
    identity: {
      agentId: "wren",
      name: "Opus 5.5",
      model: "claude-opus-5-5",
      person: "Pat",
      personId: "pat",
      project: "default",
      store: "~/.mnemos/wren.db",
    },
    hours: [{ id: "h-old", kind: "mine", modelName: "Opus 5.5" }],
    quietHours: { where: "here", hours: null, cant: null },
  });
  assert.equal(older.identity.agentName, "");
  assert.equal(older.hours[0].guarded, false);
  assert.equal(older.quietHours.via, "");

  const malformed = lifeOf({
    identity: { agentId: "wren", agentName: 42 },
    hours: [{ id: "h-odd", guarded: "yes" }],
    quietHours: { where: "here", hours: null, cant: null, via: 99 },
  });
  assert.equal(malformed.identity.agentName, "");
  assert.equal(malformed.hours[0].guarded, false);
  assert.equal(malformed.quietHours.via, "");

  const newer = lifeOf({
    identity: {
      agentId: "wren",
      agentName: "Wren",
      name: "Wren",
      model: "claude-opus-5-5",
      person: "Pat",
      personId: "pat",
      project: "default",
      store: "~/.mnemos/wren.db",
    },
    hours: [
      { id: "h-guard", kind: "mine", modelName: "Sonnet 5", guarded: true },
      { id: "h-ok", kind: "dream", modelName: "Opus 5.5", guarded: false },
    ],
    quietHours: {
      where: "here",
      hours: null,
      cant: null,
      via: "proxy.example.com",
    },
  });
  assert.equal(newer.identity.agentName, "Wren");
  assert.equal(newer.hours[0].guarded, true);
  assert.equal(newer.hours[1].guarded, false);
  assert.equal(newer.quietHours.via, "proxy.example.com");
});

test("only counts moved: every unchanged memory keeps its object, the changed one is new", async () => {
  const { state, ask } = engine(600);
  const { next: first } = await refresh(ask, NOTHING_LOADED);
  // A recall elsewhere: one memory's count moves, and the version.
  state.memories[7] = { ...state.memories[7], recalls: 1 };
  state.version = "v2";
  state.token = "t2";
  const { next } = await refresh(ask, first);
  const a = first.memories.memories;
  const b = next.memories.memories;
  assert.notEqual(b, a);
  assert.equal(b.length, 600);
  assert.equal(b[6], a[6]);
  assert.equal(b[599], a[599]);
  assert.notEqual(b[7], a[7]);
  assert.equal(b[7].recalls, 1);
  // Read again with nothing changed but the version: the list itself kept.
  state.version = "v3";
  state.token = "t3";
  const { next: again } = await refresh(ask, next);
  assert.equal(again.memories.memories, next.memories.memories);
  assert.equal(again.memories.version, "v3");
});

test("keepSame: a memory whose tie moved is new; one gone or added changes the list", () => {
  const m = (id, ties = []) => ({ id, content: id, state: "active", ties });
  const before = {
    version: "v1",
    memories: [m("a", [["b", "co_activated", 0.5, null, "agent", 1]]), m("b")],
    recalled: [],
    recalledLog: [],
  };
  const tieMoved = keepSame(before, {
    ...before,
    version: "v2",
    memories: [m("a", [["b", "co_activated", 0.6, null, "agent", 1]]), m("b")],
  });
  assert.notEqual(tieMoved.memories[0], before.memories[0]);
  assert.equal(tieMoved.memories[1], before.memories[1]);
  const added = keepSame(before, {
    ...before,
    memories: [...before.memories, m("c")],
  });
  assert.notEqual(added.memories, before.memories);
  assert.equal(added.memories[0], before.memories[0]);
  assert.equal(keepSame(null, before), before);
  // The same memories in another order: a new list (the frame's
  // `sameReading` rests on this), each memory still its own object.
  const reordered = keepSame(before, {
    ...before,
    memories: [m("b"), m("a", [["b", "co_activated", 0.5, null, "agent", 1]])],
  });
  assert.notEqual(reordered.memories, before.memories);
  assert.equal(reordered.memories[0], before.memories[1]);
  assert.equal(reordered.memories[1], before.memories[0]);
});

test("a summary's counts: moved only when a count, the unread or the waiting differ", () => {
  const s = (counts, more = {}) => ({
    missing: false,
    counts,
    unread: 0,
    waiting: 0,
    changeToken: "t",
    ...more,
  });
  assert.equal(countsMoved(s({ memories: 3 }), null), true);
  assert.equal(countsMoved(s({ memories: 3 }), s({ memories: 3 })), false);
  assert.equal(
    countsMoved(s({ memories: 3 }, { changeToken: "u" }), s({ memories: 3 })),
    false,
  );
  assert.equal(countsMoved(s({ memories: 4 }), s({ memories: 3 })), true);
  assert.equal(
    countsMoved(s({ memories: 3, notes: 1 }), s({ memories: 3 })),
    true,
  );
  assert.equal(
    countsMoved(s({ memories: 3 }, { unread: 1 }), s({ memories: 3 })),
    true,
  );
  // One let go elsewhere while another was kept: the total holds, the
  // states move.
  const states = (active, archived) => ({ active, dormant: 0, archived });
  assert.equal(
    countsMoved(
      s({ memories: 3 }, { states: states(3, 1) }),
      s({ memories: 3 }, { states: states(3, 0) }),
    ),
    true,
  );
  assert.equal(
    countsMoved(
      s({ memories: 3 }, { states: states(3, 0) }),
      s({ memories: 3 }, { states: states(3, 0) }),
    ),
    false,
  );
  const held = { ...NOTHING_LOADED, token: "t", life: {}, memories: {} };
  assert.equal(unchanged(s({}), held), true);
  assert.equal(unchanged(s({}, { changeToken: "u" }), held), false);
  assert.equal(unchanged(s({}), NOTHING_LOADED), false);
});

test("a moved token is read now, or once the minute is up when it moved no count", () => {
  const calm = {
    empty: false,
    wrote: false,
    arriving: false,
    countsMoved: false,
    lastRead: 100_000,
    now: 100_000 + 10_000,
  };
  assert.equal(readNow(calm), false);
  assert.equal(readNow({ ...calm, now: 100_000 + READ_AGAIN_EVERY_MS }), true);
  assert.equal(readNow({ ...calm, countsMoved: true }), true);
  assert.equal(readNow({ ...calm, wrote: true }), true);
  assert.equal(readNow({ ...calm, arriving: true }), true);
  assert.equal(readNow({ ...calm, empty: true }), true);
  assert.equal(readNow({ ...calm, lastRead: null }), true);
});

test("a reading again asks for what is held only when it needs it", async () => {
  const { state, ask } = engine(4);
  const { next: first } = await refresh(ask, NOTHING_LOADED);
  state.token = "t2";
  state.version = "v2";
  // Let go while the reading is out: it keeps nothing of the old reading.
  let asked = 0;
  const { next } = await readAgain(
    ask,
    () => {
      asked++;
      return asked === 1 ? first : NOTHING_LOADED;
    },
    { changeToken: "t2", counts: {}, missing: false, unread: 0, waiting: 0 },
  );
  assert.equal(asked, 2);
  assert.notEqual(next.memories.memories[0], first.memories.memories[0]);
  assert.equal(next.memories.version, "v2");
});

test("a let-go while life is out: no memory page is asked for, nothing comes back", async () => {
  const { state, ask } = engine(1200);
  let held = true;
  // The let-go lands while the engine answers `life`.
  const asking = async (request) => {
    const reply = await ask(request);
    if (request.part === "life") held = false;
    return reply;
  };
  state.asked = [];
  await assert.rejects(
    readAgain(
      asking,
      () => NOTHING_LOADED,
      { changeToken: "t1", counts: {}, missing: false, unread: 0, waiting: 0 },
      () => held,
    ),
    new RegExp(LET_GO),
  );
  assert.deepEqual(state.asked, ["life"]);
});

test("a let-go between pages: the reading stops at the next wait", async () => {
  const { state, ask } = engine(1200);
  let held = true;
  state.beforePage = (offset) => {
    if (offset === 500) held = false;
  };
  state.asked = [];
  await assert.rejects(
    loadMemories(ask, 500, () => held),
    new RegExp(LET_GO),
  );
  assert.deepEqual(state.asked, ["memories@0", "memories@500"]);
});
