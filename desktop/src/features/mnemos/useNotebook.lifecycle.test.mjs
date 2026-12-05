import assert from "node:assert/strict";
import test from "node:test";

// Just enough of a DOM for React to mount a card that renders nothing.
function installDOMShim() {
  class Target {
    addEventListener() {}
    removeEventListener() {}
  }
  class Node extends Target {
    constructor(tagName) {
      super();
      this.tagName = tagName;
      this.nodeName = tagName.toUpperCase();
      this.nodeType = 1;
      this.childNodes = [];
      this.style = {};
    }
    get ownerDocument() {
      return globalThis.document;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
  }
  class Document extends Target {
    constructor() {
      super();
      this.nodeType = 9;
      this.defaultView = globalThis;
    }
    createElement(tagName) {
      return new Node(tagName);
    }
  }
  globalThis.document = new Document();
  globalThis.HTMLElement = Node;
  globalThis.HTMLIFrameElement = Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: globalThis,
  });
}

installDOMShim();

import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { useNotebook } from "./useNotebook.ts";

/** A made-up mind of `n` memories, read in pages of 500. The first memory
 *  page waits until the test lets it answer. Counts every request. */
function engine(n) {
  const asked = [];
  let answer;
  const firstPage = new Promise((resolve) => {
    answer = resolve;
  });
  const ask = async (request) => {
    asked.push(
      request.command === "notebook"
        ? `${request.part}${request.part === "memories" ? `@${request.offset}` : ""}`
        : request.command,
    );
    if (request.command === "summary")
      return {
        kind: "summary",
        summary: {
          counts: { memories: n },
          unread: 0,
          waiting: 0,
          change_token: "t1",
        },
      };
    if (request.part === "life")
      return {
        kind: "notebook",
        part: "life",
        document: {
          journal: [],
          notes: [],
          beliefs: [],
          handoffs: [],
          memory: { states: { active: n }, version: "v1", count: n },
        },
        page: null,
        pictures: [],
      };
    if (request.part === "memories") {
      if (request.offset === 0) await firstPage;
      const end = Math.min(request.offset + request.limit, n);
      return {
        kind: "notebook",
        part: "memories",
        document: {
          version: "v1",
          memories: Array.from({ length: end - request.offset }, (_, i) => ({
            id: `m${request.offset + i}`,
            content: `Made-up memory ${request.offset + i}.`,
            state: "active",
            author: "agent",
            born: "2026-11-01T00:00:00Z",
            standing: false,
            ties: [],
          })),
          recalled: [],
        },
        page: {
          offset: request.offset,
          limit: request.limit,
          total: n,
          next: end < n ? end : null,
        },
        pictures: [],
      };
    }
    throw new Error(`unexpected ${request.command}`);
  };
  return { asked, ask, answer: () => answer() };
}

/** Mounts one card reading `mind`; `seen` gets each state it renders. */
async function mount(ask, props = { hold: 1, on: true }) {
  const seen = [];
  function Card({ hold, on }) {
    seen.push(useNotebook(ask, "made-up", hold, on, true));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(React.createElement(Card, props));
  });
  return {
    seen,
    rerender: (next) =>
      act(async () => {
        root.render(React.createElement(Card, next));
      }),
    unmount: () =>
      act(async () => {
        root.unmount();
      }),
  };
}

/** Lets every pending reply and its follow-ups run. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  });

test("a card left in place: its reading lands, both pages", async () => {
  const mind = engine(1200);
  const card = await mount(mind.ask);
  await settle();
  assert.deepEqual(mind.asked, ["summary", "life", "memories@0"]);
  mind.answer();
  await settle();
  assert.deepEqual(mind.asked, [
    "summary",
    "life",
    "memories@0",
    "memories@500",
    "memories@1000",
  ]);
  assert.equal(card.seen.at(-1).memories?.memories.length, 1200);
  await card.unmount();
});

test("leaving the place while a page is out: the read stops at its next wait", async () => {
  const mind = engine(1200);
  const card = await mount(mind.ask);
  await settle();
  const rendered = card.seen.length;
  await card.unmount();
  mind.answer();
  await settle();
  // No page after the one that was out, and nothing rendered since.
  assert.deepEqual(mind.asked, ["summary", "life", "memories@0"]);
  assert.equal(card.seen.length, rendered);
});

test("the holding let go while a page is out: the read stops, nothing comes back", async () => {
  const mind = engine(1200);
  const card = await mount(mind.ask);
  await settle();
  await card.rerender({ hold: 1, on: false });
  mind.answer();
  await settle();
  assert.deepEqual(mind.asked, ["summary", "life", "memories@0"]);
  assert.equal(card.seen.at(-1).memories, null);
  await card.unmount();
});
