import assert from "node:assert/strict";
import test from "node:test";

// Just enough of a DOM for React to mount a component that renders nothing,
// with a window that can be hidden.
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
      this.visibilityState = "visible";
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

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { HIDDEN_LIMIT_EVENT } from "./api.ts";
import { LET_GO_AFTER_MS } from "./placeClock.ts";
import { useHiddenLimit, usePlaceClock } from "./useMnemosSession.ts";

/**
 * The app's native side, made up: it keeps who listens to which event, and
 * `limit()` tells every listener of the hidden limit, with no payload, as
 * Rust's `emit_to` would. `holdListen` keeps the next registration waiting
 * until `admit()`.
 */
function nativeSide() {
  const side = {
    listening: [],
    listens: 0,
    unlistens: [],
    held: null,
    holdListen: false,
    limit() {
      for (const id of [...side.listening])
        window.__TAURI_INTERNALS__.runCallback(id, {
          event: HIDDEN_LIMIT_EVENT,
          id,
          payload: null,
        });
    },
    admit() {
      side.held?.();
    },
  };
  mockIPC((command, args) => {
    if (command === "plugin:event|listen") {
      assert.equal(args.event, HIDDEN_LIMIT_EVENT);
      side.listens += 1;
      const register = () => {
        side.listening.push(args.handler);
        return args.handler;
      };
      if (!side.holdListen) return register();
      return new Promise((resolve) => {
        side.held = () => resolve(register());
      });
    }
    if (command === "plugin:event|unlisten") {
      side.unlistens.push(args.eventId);
      side.listening = side.listening.filter((id) => id !== args.eventId);
      return null;
    }
    // The place's own commands (`mnemos_place_shown` and the rest) answer
    // nothing here.
    return null;
  });
  return side;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

async function mount(element) {
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(element);
    await settle();
  });
  return root;
}

test.afterEach(() => {
  clearMocks();
  document.visibilityState = "visible";
});

test("the page's two minutes are the native side's two minutes", () => {
  // Rust `mnemos_place.rs` HIDDEN_LIMIT is 120 s: the two must stay equal.
  assert.equal(LET_GO_AFTER_MS, 120_000);
});

test("the limit, heard while the place is mounted, lets go once per word; after unmount nothing", async () => {
  const side = nativeSide();
  let letGo = 0;
  function Listening() {
    useHiddenLimit(() => {
      letGo += 1;
    });
    return null;
  }
  const root = await mount(React.createElement(Listening));
  assert.equal(side.listens, 1);
  assert.equal(side.listening.length, 1);
  await act(async () => side.limit());
  assert.equal(letGo, 1);
  const id = side.listening[0];
  await act(async () => {
    root.unmount();
    await settle();
  });
  assert.deepEqual(side.unlistens, [id]);
  assert.equal(window.__TAURI_INTERNALS__.callbacks.has(id), false);
  await act(async () => side.limit());
  assert.equal(letGo, 1, "nothing after unmount");
});

test("unmounted before the listener is in place, it is taken out as it lands", async () => {
  const side = nativeSide();
  side.holdListen = true;
  let letGo = 0;
  function Listening() {
    useHiddenLimit(() => {
      letGo += 1;
    });
    return null;
  }
  const root = await mount(React.createElement(Listening));
  assert.equal(side.listens, 1);
  await act(async () => {
    root.unmount();
    await settle();
  });
  await act(async () => {
    side.admit();
    await settle();
  });
  assert.equal(side.unlistens.length, 1, "taken out once it landed");
  assert.deepEqual(side.listening, []);
  await act(async () => side.limit());
  assert.equal(letGo, 0);
});

test("the place's clock: the limit lets go while hidden; a second word changes nothing; shown, it is ignored", async () => {
  const side = nativeSide();
  const holds = [];
  function Clock() {
    holds.push(usePlaceClock());
    return null;
  }
  document.visibilityState = "hidden";
  const root = await mount(React.createElement(Clock));
  assert.equal(side.listening.length, 1);
  const before = holds.length;
  assert.equal(holds.at(-1).hold, 1);
  assert.equal(holds.at(-1).visible, false);
  await act(async () => side.limit());
  assert.deepEqual(holds.at(-1), { visible: false, hold: null });
  assert.equal(holds.length, before + 1, "let go once");
  await act(async () => side.limit());
  assert.equal(holds.length, before + 1, "a second word is a no-op");
  await act(async () => {
    root.unmount();
    await settle();
  });
  assert.deepEqual(side.listening, []);

  // Shown, the word cannot take away what is on screen.
  document.visibilityState = "visible";
  const shownHolds = [];
  function ShownClock() {
    shownHolds.push(usePlaceClock());
    return null;
  }
  const shownRoot = await mount(React.createElement(ShownClock));
  const shownBefore = shownHolds.length;
  await act(async () => side.limit());
  assert.equal(shownHolds.length, shownBefore);
  assert.deepEqual(shownHolds.at(-1), { visible: true, hold: 1 });
  await act(async () => {
    shownRoot.unmount();
    await settle();
  });
});
