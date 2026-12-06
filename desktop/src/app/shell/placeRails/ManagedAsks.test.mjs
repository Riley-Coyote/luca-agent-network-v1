import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PERMISSION_ANSWER_ORDER,
  PERMISSION_ANSWER_WORDS,
  PermissionAsk,
} from "./ManagedAsks.tsx";

function draw({ surface = true, remember = false, request } = {}) {
  return renderToStaticMarkup(
    createElement(PermissionAsk, {
      common: { "data-testid": "ask" },
      pending: {
        pendingId: "permission-1",
        offer: {
          deny: true,
          once: true,
          alwaysHere: remember,
          projectLabel: "Studio",
        },
        request: request ?? {
          protocol: "luca.managed.permission.v1",
          title: "Read records",
          actionPreview: "find ./ -name '*.jsonl'",
        },
      },
      surface,
      summary: "Luca asks",
    }),
  );
}
function choices(html) {
  return [...html.matchAll(/data-permission-choice="([^"]+)"/g)].map(
    (m) => m[1],
  );
}
function labels(html) {
  return [
    ...html.matchAll(/data-permission-choice="[^"]+"[^>]*>([^<]+)</g),
  ].map((m) => m[1]);
}
test("conversation sheets put one-time approval last without inventing durable access", () => {
  const html = draw();
  assert.deepEqual(choices(html), ["deny", "once"]);
  assert.match(html, /Allow once/);
  assert.match(html, /Luca asks · In Studio/);
  assert.doesNotMatch(html, /Always here/);
});
test("remembered access remains explicit, before the one-time action", () => {
  const html = draw({ remember: true });
  assert.deepEqual(choices(html), ["deny", "always", "once"]);
  assert.match(html, /Always here/);
});
// WP-82c: a room, Needs you, a Notebook, Home and the app page all draw the
// same ask with the same words in the same order, from one table; the room's
// stack differs in layout only.
test("every page says one table's words in one order, with the where", () => {
  assert.deepEqual(PERMISSION_ANSWER_ORDER, ["deny", "always", "once"]);
  assert.deepEqual(PERMISSION_ANSWER_WORDS, {
    deny: "Deny",
    always: "Always here",
    once: "Allow once",
  });
  for (const remember of [true, false]) {
    const order = PERMISSION_ANSWER_ORDER.filter(
      (key) => remember || key !== "always",
    );
    const room = draw({ surface: true, remember });
    const page = draw({ surface: false, remember });
    for (const html of [room, page]) {
      assert.deepEqual(choices(html), order);
      assert.deepEqual(
        labels(html),
        order.map((key) => PERMISSION_ANSWER_WORDS[key]),
      );
      assert.match(html, /Luca asks · In Studio/);
      assert.doesNotMatch(html, />Once<|>Always</);
    }
    assert.match(room, /data-permission-surface/);
    assert.doesNotMatch(page, /data-permission-surface/);
  }
  const outside = renderToStaticMarkup(
    createElement(PermissionAsk, {
      common: { "data-testid": "ask" },
      pending: {
        pendingId: "permission-2",
        offer: { deny: true, once: true, alwaysHere: false },
        request: { protocol: "luca.managed.permission.v1", title: "Read" },
      },
      summary: "Luca asks · #general",
    }),
  );
  assert.match(outside, /Luca asks · #general · Outside your projects/);
  // The open control speaks the same line the row shows.
  const opened = renderToStaticMarkup(
    createElement(PermissionAsk, {
      common: { "data-testid": "ask", onOpen: () => {} },
      pending: {
        pendingId: "permission-3",
        offer: { deny: true, once: true, alwaysHere: false },
        request: { protocol: "luca.managed.permission.v1", title: "Read" },
      },
      summary: "Atlas",
    }),
  );
  assert.match(
    opened,
    /aria-label="Read, Atlas · Outside your projects\. Open the conversation"/,
  );
});
test("a structured ask says the same words, with no where in its summary", () => {
  const html = draw({
    surface: false,
    remember: true,
    request: {
      protocol: "luca.managed.permission.v2",
      capability: "filesystem_read",
      risk: "routine",
      operation: "Read the notes",
      resource: { displayName: "Notes" },
    },
  });
  assert.deepEqual(labels(html), ["Deny", "Always here", "Allow once"]);
  assert.doesNotMatch(html, /Luca asks · /);
});
test("structured high-impact requests never acquire a remembered option", () => {
  const html = draw({
    remember: true,
    request: {
      protocol: "luca.managed.permission.v2",
      capability: "destructive_action",
      risk: "high_impact",
      operation: "Delete selected records",
      resource: { displayName: "Selected records" },
    },
  });
  assert.deepEqual(choices(html), ["deny", "once"]);
  assert.match(html, /Delete selected records/);
});

const companionSetup = {
  protocol: "luca.managed.permission.v2",
  capability: "harness_manage",
  risk: "high_impact",
  operation: "Follow Claude Code and Codex with the reviewed companion choices",
  resource: {
    kind: "companion_setup_combined",
    displayName: "Companion setup",
  },
};
test("combined setup offers clear choices without changing the ask's drawing", () => {
  for (const surface of [true, false]) {
    const html = draw({ surface, request: companionSetup });
    assert.deepEqual(choices(html), ["deny", "customize", "once"]);
    assert.match(html, />Not now</);
    assert.match(html, />Customize</);
    assert.match(html, />Approve</);
    assert.doesNotMatch(html, /Allow once|Always here|>Deny</);
  }
});
test("ordinary following and other permissions do not acquire Customize", () => {
  for (const request of [
    {
      ...companionSetup,
      resource: { ...companionSetup.resource, kind: "companion_setup" },
    },
    { ...companionSetup, capability: "filesystem_read" },
    { ...companionSetup, risk: "routine" },
  ]) {
    const html = draw({ request });
    assert.doesNotMatch(html, /Customize|>Approve<|>Not now</);
    assert.ok(choices(html).includes("once"));
  }
});

function drawAsked(askedAtMs, common = { "data-testid": "ask" }) {
  return renderToStaticMarkup(
    createElement(PermissionAsk, {
      common,
      pending: {
        askedAtMs,
        pendingId: "permission-asked",
        offer: { deny: true, once: true, alwaysHere: false },
        request: {
          protocol: "luca.managed.permission.v1",
          title: "Read records",
        },
      },
      surface: true,
      summary: "Luca asks",
    }),
  );
}
test("in its conversation a card says when it was asked, once a minute old (WP-82)", () => {
  const old = drawAsked(Date.now() - 12 * 60_000);
  assert.match(old, /data-testid="ask-asked-at"/);
  assert.match(old, / · Asked /);
  assert.doesNotMatch(drawAsked(Date.now() - 30_000), /Asked /);
  assert.doesNotMatch(drawAsked(undefined), /Asked /);
  // In a list the note says how long it waited; the row never says both.
  assert.doesNotMatch(
    drawAsked(Date.now() - 12 * 60_000, {
      "data-testid": "ask",
      onOpen: () => {},
    }),
    /Asked /,
  );
});
