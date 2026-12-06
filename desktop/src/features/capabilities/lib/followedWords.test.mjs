import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  needsYouCount,
  ownWordsUnderAsk,
  NEEDS_YOU_TAGS,
  followedMessageWords,
  followedRank,
  followedTimeLabel,
  runtimeTaskWords,
  saysWordAtRest,
  wantsALook,
  sessionActivityWords,
  taskNeedsYou,
} from "./followedWords.ts";

// A fixed afternoon: made-up times only.
const NOW = new Date(2026, 11, 4, 16, 0, 0);
const AT = new Date(2026, 11, 4, 14, 14, 0).getTime();

function sent(overrides = {}) {
  return {
    state: "awaiting_native",
    runtimeFamily: "claude_code",
    controlOwner: "native_app",
    completedAt: null,
    updatedAt: "2026-12-04T12:00:00.000Z",
    ...overrides,
  };
}

const view = (words) =>
  words && {
    stage: words.stage,
    tag: words.tag,
    tone: words.tone,
    alive: words.alive,
  };

describe("followedMessageWords: before a step is proven", () => {
  const cases = [
    ["queued", "sending", "Sending…", "calm"],
    ["awaiting_native", "delivered", "Delivered", "calm"],
    ["interrupted", "not_confirmed", "Not sure it arrived", "unsure"],
    ["failed", "not_delivered", "Not delivered", "failed"],
  ];
  for (const [state, stage, tag, tone] of cases)
    it(`${state} says ${tag}`, () => {
      assert.deepEqual(view(followedMessageWords(sent({ state }), NOW)), {
        stage,
        tag,
        tone,
        alive: false,
      });
    });

  it("only Sending… keeps an ellipsis", () => {
    for (const [state] of cases) {
      const words = followedMessageWords(sent({ state }), NOW);
      assert.equal(words.tag.includes("…"), state === "queued");
    }
  });

  it("a run Polyphonic owns is not a followed message", () => {
    assert.equal(followedMessageWords(sent({ state: "active" }), NOW), null);
    assert.equal(followedMessageWords(sent({ state: "succeeded" }), NOW), null);
  });
});

describe("followedMessageWords: a proven step beats the send", () => {
  const step = (name, extra = {}) =>
    sent({ nativeProgress: { step: name, at: AT, ...extra } });

  const cases = [
    ["picked_up", {}, "picked_up", "Picked up", "calm", false],
    ["working", {}, "working", "Working", "calm", true],
    ["finished", {}, "finished", "Finished · 2:14 pm", "done", false],
    [
      "interrupted",
      {},
      "interrupted",
      "Stopped in Claude Code",
      "unsure",
      false,
    ],
    ["failed", {}, "failed", "Hit an error", "failed", false],
    ["not_delivered", {}, "not_delivered", "Not delivered", "failed", false],
  ];
  for (const [name, extra, stage, tag, tone, alive] of cases)
    it(`${name} says ${tag}`, () => {
      assert.deepEqual(view(followedMessageWords(step(name, extra), NOW)), {
        stage,
        tag,
        tone,
        alive,
      });
    });

  for (const [kind, tag] of [
    ["question", "Has a question"],
    ["permission", "Needs your OK"],
    ["other", "Needs you"],
  ])
    it(`needs you, ${kind}, says ${tag}, where, and asks`, () => {
      const words = followedMessageWords(
        step("needs_you", { needsYouKind: kind }),
        NOW,
      );
      // Answering means going to the session's own app: the tag says where.
      assert.equal(words.tag, `${tag} in Claude Code`);
      assert.equal(words.shortTag, tag);
      assert.equal(words.short, "Needs you");
      assert.equal(words.tone, "asks");
      assert.equal(words.needsYouKind, kind);
    });

  it("needs you with no kind says Needs you", () => {
    assert.equal(
      followedMessageWords(step("needs_you"), NOW).tag,
      "Needs you in Claude Code",
    );
  });

  it("the step wins even when the send itself failed", () => {
    assert.equal(
      followedMessageWords(
        sent({ state: "failed", nativeProgress: { step: "working", at: AT } }),
        NOW,
      ).tag,
      "Working",
    );
  });

  it("names Codex where Codex is the app, and only on needs-you", () => {
    const codex = (step) =>
      followedMessageWords(
        sent({ runtimeFamily: "codex", nativeProgress: { step, at: AT } }),
        NOW,
      );
    assert.equal(codex("needs_you").tag, "Needs you in Codex");
    assert.equal(codex("needs_you").where, " in Codex");
    assert.equal(codex("failed").tag, "Hit an error");
    assert.equal(codex("failed").where, "");
    // A session's own stop says where it stopped; its short word is bare.
    assert.equal(codex("interrupted").tag, "Stopped in Codex");
    assert.equal(codex("interrupted").where, " in Codex");
    assert.equal(codex("interrupted").short, "Stopped");
  });

  it("an ending's time follows the app page's row time", () => {
    const yesterday = new Date(2026, 11, 3, 9, 5).getTime();
    assert.equal(
      followedMessageWords(step("finished", { at: yesterday }), NOW).tag,
      "Finished · Yesterday",
    );
    assert.equal(
      followedMessageWords(step("finished", { at: yesterday }), NOW).word,
      "Finished",
    );
    const earlier = new Date(2026, 10, 3, 9, 5).getTime();
    assert.equal(followedTimeLabel(earlier, NOW), "Nov 3");
    assert.equal(followedTimeLabel(0, NOW), "");
  });
});

describe("followedMessageWords: a follow that ended", () => {
  it("could never be followed says so after Delivered", () => {
    const words = followedMessageWords(
      sent({ nativeFollowEnded: "could_never_be_followed" }),
      NOW,
    );
    assert.equal(words.tag, "Delivered · can't follow it");
    assert.equal(words.tone, "calm");
  });

  it("never re-words a send not sure to have arrived as Delivered", () => {
    const unsure = followedMessageWords(
      sent({
        state: "interrupted",
        nativeFollowEnded: "could_never_be_followed",
      }),
      NOW,
    );
    assert.equal(unsure.tag, "Not sure it arrived");
    assert.equal(unsure.tone, "unsure");
  });

  it("never re-words a send that failed as Delivered", () => {
    const failed = followedMessageWords(
      sent({ state: "failed", nativeFollowEnded: "could_never_be_followed" }),
      NOW,
    );
    assert.equal(failed.tag, "Not delivered");
    assert.equal(failed.tone, "failed");
  });

  it("stopped after a day keeps the last tag and is unsure", () => {
    const words = followedMessageWords(
      sent({
        nativeFollowEnded: "stopped_after_a_day",
        nativeProgress: {
          step: "needs_you",
          needsYouKind: "permission",
          at: AT,
        },
      }),
      NOW,
    );
    assert.equal(words.tag, "Needs your OK in Claude Code · no news for a day");
    assert.equal(words.short, "No news");
    assert.equal(words.tone, "unsure");
    assert.equal(words.alive, false);
  });

  it("stopped after a day with no step says Delivered", () => {
    assert.equal(
      followedMessageWords(
        sent({ nativeFollowEnded: "stopped_after_a_day" }),
        NOW,
      ).tag,
      "Delivered · no news for a day",
    );
  });

  it("lost track keeps the last tag, says lost track of it, and is unsure", () => {
    const words = followedMessageWords(
      sent({
        nativeFollowEnded: "lost_track",
        nativeProgress: { step: "working", at: AT },
      }),
      NOW,
    );
    assert.equal(words.tag, "Working · lost track of it");
    assert.equal(words.short, "No news");
    assert.equal(words.tone, "unsure");
    assert.equal(words.alive, false);
  });

  it("lost track with no step says Delivered · lost track of it", () => {
    const words = followedMessageWords(
      sent({ nativeFollowEnded: "lost_track" }),
      NOW,
    );
    assert.equal(words.tag, "Delivered · lost track of it");
    assert.equal(words.short, "No news");
    assert.equal(words.tone, "unsure");
  });

  it("can't follow it is the calm case alone; lost track is never said that way", () => {
    const never = followedMessageWords(
      sent({ nativeFollowEnded: "could_never_be_followed" }),
      NOW,
    );
    const lost = followedMessageWords(
      sent({ nativeFollowEnded: "lost_track" }),
      NOW,
    );
    assert.equal(never.tag.includes("can't follow it"), true);
    assert.equal(never.tone, "calm");
    assert.equal(lost.tag.includes("can't follow it"), false);
    assert.equal(lost.tag.includes("lost track of it"), true);
  });

  it("lost track is never applied over an ending", () => {
    for (const [step, tag] of [
      ["finished", "Finished · 2:14 pm"],
      ["failed", "Hit an error"],
      ["interrupted", "Stopped in Claude Code"],
    ])
      assert.equal(
        followedMessageWords(
          sent({
            nativeFollowEnded: "lost_track",
            nativeProgress: { step, at: AT },
          }),
          NOW,
        ).tag,
        tag,
      );
    assert.equal(
      followedMessageWords(
        sent({ state: "failed", nativeFollowEnded: "lost_track" }),
        NOW,
      ).tag,
      "Not delivered",
    );
  });

  it("an ending is not changed by a follow that ended", () => {
    assert.equal(
      followedMessageWords(
        sent({
          nativeFollowEnded: "stopped_after_a_day",
          nativeProgress: { step: "finished", at: AT },
        }),
        NOW,
      ).tag,
      "Finished · 2:14 pm",
    );
  });
});

describe("runtimeTaskWords: a task Polyphonic runs", () => {
  const own = (state, overrides = {}) =>
    sent({ state, controlOwner: "polyphonic", ...overrides });

  it("working, and needs-you wins over working", () => {
    assert.equal(runtimeTaskWords(own("active"), { now: NOW }).tag, "Working");
    assert.equal(
      runtimeTaskWords(own("active"), { needsYou: "permission", now: NOW }).tag,
      "Needs your OK",
    );
    assert.equal(
      runtimeTaskWords(own("queued"), { needsYou: "question", now: NOW }).tag,
      "Has a question",
    );
  });

  it("a run not started yet says Starting…, the other tag with an ellipsis", () => {
    const words = runtimeTaskWords(own("queued"), { now: NOW });
    assert.equal(words.tag, "Starting…");
    assert.equal(words.stage, "starting");
    assert.equal(words.tone, "calm");
  });

  it("finished says Finished with its time, never Done", () => {
    const words = runtimeTaskWords(
      own("succeeded", { completedAt: new Date(AT).toISOString() }),
      { now: NOW },
    );
    assert.equal(words.tag, "Finished · 2:14 pm");
    assert.equal(words.tone, "done");
  });

  it("each other state has its own tag and tone", () => {
    assert.deepEqual(
      ["stopping", "stopped", "interrupted", "failed"].map((state) => {
        const words = runtimeTaskWords(own(state), { now: NOW });
        return [words.tag, words.tone];
      }),
      [
        ["Stopping", "calm"],
        // A stop the person made here is at rest; one nobody chose rings
        // (WP-80b, Decided 7).
        ["Stopped", "calm"],
        ["Stopped when the app closed", "unsure"],
        ["Hit an error", "failed"],
      ],
    );
  });

  it("a followed message reads the followed words", () => {
    assert.equal(
      runtimeTaskWords(sent({ nativeProgress: { step: "working", at: AT } }), {
        needsYou: "permission",
        now: NOW,
      }).tag,
      "Working",
    );
  });
});

describe("sessionActivityWords", () => {
  it("says Working, the three needs-you tags, and nothing at idle", () => {
    assert.equal(sessionActivityWords("working").tag, "Working");
    for (const [kind, tag] of Object.entries(NEEDS_YOU_TAGS))
      assert.equal(sessionActivityWords("needs_you", kind).tag, tag);
    assert.equal(sessionActivityWords("idle"), null);
    assert.equal(sessionActivityWords(undefined), null);
  });
});

describe("needsYouCount", () => {
  it("one needs you; two or more need you", () => {
    assert.equal(needsYouCount(1), "1 needs you");
    assert.equal(needsYouCount(2), "2 need you");
    assert.equal(needsYouCount(3), "3 need you");
  });
});

describe("wantsALook", () => {
  // WP-80b, Decided 7: the ring means "wants a look", everywhere. A tag with
  // a ring (unsure) or a filled dot (failed) wants a look; nothing else does.
  it("every ring and every error; nothing else", () => {
    const at = (overrides) => followedMessageWords(sent(overrides), NOW);
    assert.equal(wantsALook(at({ state: "failed" })), true);
    assert.equal(wantsALook(at({ state: "interrupted" })), true);
    for (const step of ["failed", "interrupted", "not_delivered"])
      assert.equal(
        wantsALook(at({ nativeProgress: { step, at: AT } })),
        true,
        step,
      );
    // No news for a day, and can't follow it: rings.
    for (const nativeFollowEnded of ["stopped_after_a_day", "lost_track"])
      assert.equal(
        wantsALook(
          at({
            nativeFollowEnded,
            nativeProgress: { step: "working", at: AT },
          }),
        ),
        true,
        nativeFollowEnded,
      );
    for (const step of ["finished", "working", "needs_you", "picked_up"])
      assert.equal(
        wantsALook(at({ nativeProgress: { step, at: AT } })),
        false,
        step,
      );
    assert.equal(wantsALook(at({})), false);
    // An own run cut off when the app closed rings; one the person stopped
    // here is at rest.
    const ownRun = (state) =>
      runtimeTaskWords(sent({ controlOwner: "polyphonic", state }), {
        now: NOW,
      });
    assert.equal(wantsALook(ownRun("interrupted")), true);
    assert.equal(wantsALook(ownRun("stopped")), false);
    // The rule is the tone's, whatever the stage says.
    for (const tone of ["unsure", "failed"])
      assert.equal(wantsALook({ stage: "working", tone }), true, tone);
    for (const tone of ["calm", "asks", "done"])
      assert.equal(wantsALook({ stage: "not_confirmed", tone }), false, tone);
  });
});

describe("followedRank", () => {
  it("needs you, wants a look, working, on its way, then the rest", () => {
    const at = (overrides) => followedMessageWords(sent(overrides), NOW);
    const ranks = [
      at({ nativeProgress: { step: "needs_you", at: AT } }),
      at({ nativeProgress: { step: "failed", at: AT } }),
      at({ state: "interrupted" }),
      at({ nativeProgress: { step: "working", at: AT } }),
      at({ state: "queued" }),
      at({}),
      at({ nativeProgress: { step: "picked_up", at: AT } }),
      at({ nativeProgress: { step: "finished", at: AT } }),
      at({ nativeProgress: { step: "interrupted", at: AT } }),
    ].map(followedRank);
    // Stopped is a ring: it sorts with errors (WP-80b, Decided 7).
    assert.deepEqual(ranks, [0, 1, 1, 2, 3, 3, 3, 4, 1]);
  });
  it("Stopped, no news and can't follow it rank above working", () => {
    const at = (overrides) => followedMessageWords(sent(overrides), NOW);
    const working = followedRank(
      at({ nativeProgress: { step: "working", at: AT } }),
    );
    const rings = [
      at({ nativeProgress: { step: "interrupted", at: AT } }),
      at({
        nativeFollowEnded: "stopped_after_a_day",
        nativeProgress: { step: "working", at: AT },
      }),
      at({
        nativeFollowEnded: "lost_track",
        nativeProgress: { step: "working", at: AT },
      }),
      runtimeTaskWords(
        sent({ controlOwner: "polyphonic", state: "interrupted" }),
        { now: NOW },
      ),
    ];
    for (const words of rings) {
      assert.equal(followedRank(words), 1, words.tag);
      assert.ok(followedRank(words) < working, words.tag);
    }
  });
  it("a stop the person made here ranks with the rest", () => {
    const stopped = runtimeTaskWords(
      sent({ controlOwner: "polyphonic", state: "stopped" }),
      { now: NOW },
    );
    assert.equal(stopped.tone, "calm");
    assert.equal(followedRank(stopped), 4);
  });
});

describe("taskNeedsYou", () => {
  const own = { conversationId: "c1", residentPubkey: "ABC" };
  it("an OK beats a question; another conversation does not count", () => {
    assert.equal(taskNeedsYou(own, []), null);
    assert.equal(
      taskNeedsYou(own, [
        { kind: "question", conversationId: "c1", residentPubkey: "abc" },
        { kind: "permission", conversationId: "c1", residentPubkey: "abc" },
      ]),
      "permission",
    );
    assert.equal(
      taskNeedsYou(own, [
        { kind: "question", conversationId: "c1", residentPubkey: "abc" },
      ]),
      "question",
    );
    assert.equal(
      taskNeedsYou(own, [
        { kind: "permission", conversationId: "c2", residentPubkey: "abc" },
      ]),
      null,
    );
  });
});

describe("the forms under the app's own name", () => {
  it("leave out the app, and the time where the place says when", () => {
    const failed = followedMessageWords(
      sent({ nativeProgress: { step: "failed", at: AT } }),
      NOW,
    );
    assert.equal(failed.tag, "Hit an error");
    assert.equal(failed.short, "Error");
    assert.equal(failed.shortTag, "Hit an error");
    const stopped = followedMessageWords(
      sent({ nativeProgress: { step: "interrupted", at: AT } }),
      NOW,
    );
    assert.equal(stopped.short, "Stopped");
    const finished = followedMessageWords(
      sent({ nativeProgress: { step: "finished", at: AT } }),
      NOW,
    );
    assert.equal(finished.short, "Finished");
    assert.equal(finished.shortTag, "Finished · 2:14 pm");
    assert.equal(finished.time, "2:14 pm");
    const own = runtimeTaskWords(
      sent({ state: "failed", controlOwner: "polyphonic" }),
      { now: NOW },
    );
    assert.equal(own.short, "Error");
    assert.equal(own.shortTag, "Hit an error");
    // Work Polyphonic runs has its card right there: no "in {app}".
    const asking = runtimeTaskWords(
      sent({ controlOwner: "polyphonic", state: "active" }),
      {
        needsYou: "permission",
        now: NOW,
      },
    );
    assert.equal(asking.tag, "Needs your OK");
    assert.equal(asking.short, "Needs you");
  });

  it("every short word is nine characters or fewer", () => {
    const step = (name, extra = {}) =>
      sent({ nativeProgress: { step: name, at: AT }, ...extra });
    const steps = [
      "picked_up",
      "working",
      "needs_you",
      "finished",
      "interrupted",
      "failed",
      "not_delivered",
    ];
    const all = [
      ...steps.map((each) => followedMessageWords(step(each), NOW)),
      ...["queued", "awaiting_native", "interrupted", "failed"].map((state) =>
        followedMessageWords(sent({ state }), NOW),
      ),
      followedMessageWords(
        sent({ nativeFollowEnded: "could_never_be_followed" }),
        NOW,
      ),
      followedMessageWords(
        step("working", { nativeFollowEnded: "stopped_after_a_day" }),
        NOW,
      ),
      followedMessageWords(
        step("working", { nativeFollowEnded: "lost_track" }),
        NOW,
      ),
      ...[
        "queued",
        "active",
        "stopping",
        "succeeded",
        "stopped",
        "interrupted",
        "failed",
      ].map((state) =>
        runtimeTaskWords(sent({ state, controlOwner: "polyphonic" }), {
          now: NOW,
        }),
      ),
    ];
    for (const words of all)
      assert.ok(words.short.length <= 9, `${words.stage}: ${words.short}`);
  });
});

describe("saysWordAtRest: the rail's rule", () => {
  const day = (offset) => new Date(2026, 11, 4 + offset, 9, 0).getTime();
  it("a live state always says its word", () => {
    assert.equal(
      saysWordAtRest(
        runtimeTaskWords(
          sent({ state: "active", controlOwner: "polyphonic" }),
          { now: NOW },
        ),
        NOW,
      ),
      true,
    );
    assert.equal(
      saysWordAtRest(
        runtimeTaskWords(
          sent({ state: "queued", controlOwner: "polyphonic" }),
          { now: NOW },
        ),
        NOW,
      ),
      true,
    );
    assert.equal(
      saysWordAtRest(followedMessageWords(sent({ state: "queued" }), NOW), NOW),
      true,
    );
    assert.equal(
      saysWordAtRest(
        followedMessageWords(
          sent({
            nativeProgress: {
              step: "needs_you",
              needsYouKind: "question",
              at: day(-3),
            },
          }),
          NOW,
        ),
        NOW,
      ),
      true,
    );
  });
  it("an ending only on its day; the rest rests on its time", () => {
    const finished = (at) =>
      followedMessageWords(
        sent({ nativeProgress: { step: "finished", at } }),
        NOW,
      );
    assert.equal(saysWordAtRest(finished(day(0)), NOW), true);
    assert.equal(saysWordAtRest(finished(day(-1)), NOW), false);
    // A message still on its way is live news: Delivered says its word.
    assert.equal(saysWordAtRest(followedMessageWords(sent(), NOW), NOW), true);
    // A run the person stopped yesterday rests on its time.
    assert.equal(
      saysWordAtRest(
        runtimeTaskWords(
          sent({
            controlOwner: "polyphonic",
            state: "stopped",
            completedAt: new Date(day(-1)).toISOString(),
          }),
          { now: NOW },
        ),
        NOW,
      ),
      false,
    );
  });
  it("a row that wants a look always says its word, never a bare time", () => {
    const failedYesterday = followedMessageWords(
      sent({ nativeProgress: { step: "failed", at: day(-1) } }),
      NOW,
    );
    assert.equal(saysWordAtRest(failedYesterday, NOW), true);
    assert.equal(
      saysWordAtRest(
        followedMessageWords(sent({ state: "interrupted" }), NOW),
        NOW,
      ),
      true,
    );
    // Stopped, no news and can't follow it want a look too: never a bare
    // time (WP-80b, Decided 7).
    for (const words of [
      followedMessageWords(
        sent({ nativeProgress: { step: "interrupted", at: day(-1) } }),
        NOW,
      ),
      followedMessageWords(
        sent({
          nativeFollowEnded: "stopped_after_a_day",
          nativeProgress: { step: "working", at: day(-1) },
        }),
        NOW,
      ),
      followedMessageWords(
        sent({
          nativeFollowEnded: "lost_track",
          nativeProgress: { step: "working", at: day(-1) },
        }),
        NOW,
      ),
    ])
      assert.equal(saysWordAtRest(words, NOW), true, words.tag);
  });
});

describe("an own task under the ask it waits on, in a stack", () => {
  const own = (state) => ({
    state,
    runtimeFamily: "claude_code",
    nativeProgress: undefined,
    nativeFollowEnded: undefined,
    controlOwner: "polyphonic",
    completedAt: null,
    updatedAt: new Date(AT).toISOString(),
  });
  it("says it waits, calmly, with no mark, and keeps its place", () => {
    for (const [kind, said] of [
      ["permission", "Waiting for your OK"],
      ["question", "Waiting for your answer"],
    ]) {
      const before = runtimeTaskWords(own("active"), {
        needsYou: kind,
        now: NOW,
      });
      const after = ownWordsUnderAsk(before, kind);
      assert.equal(after.tag, said);
      assert.equal(after.tone, "calm");
      assert.equal(after.alive, false);
      assert.equal(wantsALook(after), false);
      // Its place comes from the words before (the strip ranks those, so
      // it still leads); only what the row says changes.
      assert.equal(followedRank(before), 0);
      assert.equal(after.stage, before.stage);
      // The short word is the rail's, and stays.
      assert.equal(after.short, before.short);
    }
  });
  it("leaves every other word alone", () => {
    const working = runtimeTaskWords(own("active"), { now: NOW });
    assert.equal(ownWordsUnderAsk(working, null), working);
    const other = runtimeTaskWords(own("active"), {
      needsYou: "other",
      now: NOW,
    });
    assert.equal(ownWordsUnderAsk(other, "other"), other);
    assert.equal(ownWordsUnderAsk(null, "permission"), null);
  });
});
