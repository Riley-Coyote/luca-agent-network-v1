import assert from "node:assert/strict";
import test from "node:test";

import { findNewestMainFlowMessage, isThreadReply } from "./threading.ts";

const CHANNEL = "0e6b0000-0000-4000-8000-000000000001";
const OWNER = "deadbeef".repeat(8);

const owner = {
  id: "owner",
  tags: [
    ["h", CHANNEL],
    ["p", "a".repeat(64)],
  ],
};
// Exactly the tags managed_message_event.rs writes for a timeline answer.
const answer = {
  id: "answer",
  tags: [
    ["h", CHANNEL],
    ["e", "owner", "", "reply"],
    ["p", OWNER],
    ["luca-managed-dispatch", "owner"],
    ["broadcast", "1"],
  ],
};
const threadOnly = {
  id: "thread-only",
  tags: [
    ["h", CHANNEL],
    ["e", "owner", "", "reply"],
    ["p", OWNER],
  ],
};

test("an agent's broadcast answer is the newest message the main flow shows", () => {
  assert.equal(findNewestMainFlowMessage([owner, answer]), answer);
});

test("a reply that lives only in its thread is never where the marker lands", () => {
  assert.equal(findNewestMainFlowMessage([owner, threadOnly]), owner);
  assert.equal(findNewestMainFlowMessage([owner, answer, threadOnly]), answer);
  assert.equal(findNewestMainFlowMessage([threadOnly]), null);
  assert.equal(findNewestMainFlowMessage([]), null);
});

test("the read side and the unread side draw the same line", () => {
  for (const message of [owner, answer, threadOnly]) {
    assert.equal(
      findNewestMainFlowMessage([message]) === message,
      !isThreadReply(message.tags),
    );
  }
});
