import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";

import {
  keepListReads,
  listReadEnded,
  queryListStanding,
} from "./listStanding.ts";

// WP-68: a list's standing, from what the query cache truly holds after
// real reads and real hand-set rows, kept from the client's start as the app
// keeps them (WP-68 round 3).
function cache() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { gcTime: Number.POSITIVE_INFINITY, retry: false },
    },
  });
  keepListReads(client);
  const key = ["waiting-list"];
  const standing = () =>
    queryListStanding(
      client.getQueryCache().find({ exact: true, queryKey: key })?.state,
      listReadEnded(client, key),
    );
  const read = (queryFn) =>
    client
      .fetchQuery({ queryFn, queryKey: key, staleTime: 0 })
      .catch(() => undefined);
  const fails = () => Promise.reject(new Error("The list could not be read."));
  return { client, fails, key, read, standing };
}

test("a list not read yet has not answered", () => {
  const { client, standing } = cache();
  assert.equal(standing(), "unanswered");
  client.clear();
});

test("a read that brings the list answers it, and a failed read fails it", async () => {
  const { client, fails, read, standing } = cache();
  await read(() => Promise.resolve([]));
  assert.equal(standing(), "answered");
  await read(fails);
  assert.equal(standing(), "failed");
  client.clear();
});

test("rows set by hand after a failed read leave the list failed", async () => {
  const { client, fails, key, read, standing } = cache();
  await read(fails);
  client.setQueryData(key, [{ id: "from-a-live-event" }]);
  assert.equal(standing(), "failed");
  await read(() => Promise.resolve([{ id: "from-a-live-event" }]));
  assert.equal(standing(), "answered", "until a read answers");
  client.setQueryData(key, []);
  assert.equal(standing(), "answered", "rows set by hand keep an answer");
  client.clear();
});

test("rows set by hand while the first read is under way answer nothing", async () => {
  const { client, key, read, standing } = cache();
  let finish = () => {};
  const answer = new Promise((resolve) => {
    finish = () => resolve([]);
  });
  const reading = read(() => answer);
  client.setQueryData(key, [{ id: "from-a-live-event" }]);
  assert.equal(standing(), "unanswered");
  finish();
  await reading;
  assert.equal(standing(), "answered");
  client.clear();
});

test("rows set by hand before any read answer nothing, until a read ends", async () => {
  const { client, fails, key, read, standing } = cache();
  client.setQueryData(key, [{ id: "from-a-live-event" }]);
  assert.equal(standing(), "unanswered", "only a read answers a list");
  client.setQueryData(key, [{ id: "and-another" }]);
  assert.equal(standing(), "unanswered");
  await read(fails);
  assert.equal(standing(), "failed");
  await read(() => Promise.resolve([]));
  assert.equal(standing(), "answered");
  client.clear();
});

test("a list's read is kept on its query: a new query for it is unread", async () => {
  const { client, key, read, standing } = cache();
  await read(() => Promise.resolve([]));
  assert.equal(standing(), "answered");
  client.removeQueries({ queryKey: key });
  client.setQueryData(key, [{ id: "from-a-live-event" }]);
  assert.equal(standing(), "unanswered");
  client.clear();
});
