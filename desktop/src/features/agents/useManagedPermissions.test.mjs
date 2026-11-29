import assert from "node:assert/strict";
import test from "node:test";

import { createManagedPermissionRefresh } from "./useManagedPermissions.ts";

function fixture() {
  const requests = [];
  const snapshots = [];
  const refresh = createManagedPermissionRefresh(
    () =>
      new Promise((resolve, reject) => {
        requests.push({ resolve, reject });
      }),
    (pending) => snapshots.push(pending),
  );
  return { ...refresh, requests, snapshots };
}

const permission = { pendingId: "mira-public-page" };

test("an older empty snapshot cannot hide a newly pending delegated approval", async () => {
  const state = fixture();
  const initial = state.refresh();
  const pending = state.refresh();
  state.requests[1].resolve([permission]);
  await pending;
  state.requests[0].resolve([]);
  await initial;
  assert.deepEqual(state.snapshots, [[permission]]);
});

test("an older pending snapshot cannot resurrect an answered approval", async () => {
  const state = fixture();
  const pending = state.refresh();
  const resolved = state.refresh();
  state.requests[1].resolve([]);
  await resolved;
  state.requests[0].resolve([permission]);
  await pending;
  assert.deepEqual(state.snapshots, [[]]);
});

test("a stale read failure cannot erase the latest approval", async () => {
  const state = fixture();
  const initial = state.refresh();
  const pending = state.refresh();
  state.requests[1].resolve([permission]);
  await pending;
  state.requests[0].reject(new Error("old read failed"));
  await initial;
  assert.deepEqual(state.snapshots, [[permission]]);
});

test("the latest read failure stays fail-closed", async () => {
  const state = fixture();
  const pending = state.refresh();
  state.requests[0].reject(new Error("read failed"));
  await pending;
  // The empty snapshot removes actionable controls, never grants access.
  assert.deepEqual(state.snapshots, [[]]);
});

test("a disposed subscription cannot publish its in-flight snapshot", async () => {
  const state = fixture();
  const pending = state.refresh();
  state.dispose();
  state.requests[0].resolve([permission]);
  await pending;
  assert.deepEqual(state.snapshots, []);
});

// WP-68: a reader that asks is told where the latest read left the list.
function told() {
  const requests = [];
  const snapshots = [];
  const standings = [];
  const refresh = createManagedPermissionRefresh(
    () =>
      new Promise((resolve, reject) => {
        requests.push({ resolve, reject });
      }),
    (pending) => snapshots.push(pending),
    (standing) => standings.push(standing),
  );
  return { ...refresh, requests, snapshots, standings };
}

test("the latest read says where the list stands; a failure is still an empty list", async () => {
  const state = told();
  const first = state.refresh();
  state.requests[0].reject(new Error("read failed"));
  await first;
  assert.deepEqual(state.snapshots, [[]]);
  assert.deepEqual(state.standings, ["failed"]);
  const again = state.refresh();
  state.requests[1].resolve([permission]);
  await again;
  assert.deepEqual(state.snapshots, [[], [permission]]);
  assert.deepEqual(state.standings, ["failed", "answered"]);
});

test("a stale read never says where the list stands", async () => {
  const state = told();
  const initial = state.refresh();
  const latest = state.refresh();
  state.requests[1].resolve([permission]);
  await latest;
  state.requests[0].reject(new Error("old read failed"));
  await initial;
  assert.deepEqual(state.standings, ["answered"]);
  state.dispose();
});
