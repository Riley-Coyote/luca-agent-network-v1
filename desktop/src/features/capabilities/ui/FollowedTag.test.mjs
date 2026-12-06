import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { followedMessageWords } from "../lib/followedWords.ts";
import { FollowedTag } from "./FollowedTag.tsx";

const AT = new Date(2026, 11, 4, 14, 14).getTime();
const NOW = new Date(2026, 11, 4, 15, 0);
const sent = (extra = {}) => ({
  state: "awaiting_native",
  runtimeFamily: "claude_code",
  nativeProgress: undefined,
  nativeFollowEnded: undefined,
  ...extra,
});
const tag = (task, form) =>
  renderToStaticMarkup(
    createElement(FollowedTag, {
      form,
      words: followedMessageWords(task, NOW),
    }),
  );

test("wherever the ring is drawn, the tag says what it means to a screen reader", () => {
  for (const task of [
    sent({ nativeProgress: { step: "interrupted", at: AT } }),
    sent({ nativeProgress: { step: "failed", at: AT } }),
    sent({
      nativeFollowEnded: "lost_track",
      nativeProgress: { step: "working", at: AT },
    }),
    sent({ state: "interrupted" }),
  ])
    for (const form of ["tag", "short"]) {
      const html = tag(task, form);
      assert.match(
        html,
        /<span class="sr-only">, needs a look<\/span><\/span>$/,
        html,
      );
    }
});

test("a calm, a working or an asking tag says nothing more", () => {
  for (const task of [
    sent(),
    sent({ nativeProgress: { step: "working", at: AT } }),
    sent({ nativeProgress: { step: "finished", at: AT } }),
    sent({
      nativeProgress: { step: "needs_you", needsYouKind: "permission", at: AT },
    }),
    sent({ nativeFollowEnded: "could_never_be_followed" }),
  ])
    assert.doesNotMatch(tag(task, "tag"), /needs a look/);
});
