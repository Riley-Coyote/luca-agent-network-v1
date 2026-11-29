import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  homeBaseDrewOn,
  homeBaseGreeting,
  homeBaseNowText,
  homeBaseOnThisMac,
  homeBasePlaces,
  homeBaseSentence,
} from "./homeBaseModel.ts";

describe("homeBaseGreeting", () => {
  it("says the hour's word from 5:00, 12:00 and 17:00", () => {
    const at = (hour) => homeBaseGreeting(hour, "Riley");
    assert.equal(at(5), "Good morning, Riley.");
    assert.equal(at(11), "Good morning, Riley.");
    assert.equal(at(12), "Good afternoon, Riley.");
    assert.equal(at(16), "Good afternoon, Riley.");
    assert.equal(at(17), "Good evening, Riley.");
    assert.equal(at(23), "Good evening, Riley.");
    assert.equal(at(0), "Good evening, Riley.");
    assert.equal(at(4), "Good evening, Riley.");
  });

  it("with no name says the hour's words alone", () => {
    assert.equal(homeBaseGreeting(19, null), "Good evening.");
    assert.equal(homeBaseGreeting(19, "  "), "Good evening.");
    assert.equal(homeBaseGreeting(9), "Good morning.");
    assert.equal(homeBaseGreeting(14, " Riley "), "Good afternoon, Riley.");
  });
});

describe("homeBaseSentence", () => {
  it("says what waits in every wording", () => {
    assert.equal(homeBaseSentence(0, 0), "Nothing is waiting on you.");
    assert.equal(homeBaseSentence(1, 0), "One thing is waiting on you.");
    const words = "Two Three Four Five Six Seven Eight Nine Ten".split(" ");
    for (const [index, word] of words.entries()) {
      assert.equal(
        homeBaseSentence(index + 2, 0),
        `${word} things are waiting on you.`,
      );
      assert.equal(
        homeBaseSentence(0, index + 2),
        `Nothing is waiting on you. ${word} tasks are in motion.`,
      );
    }
    assert.equal(homeBaseSentence(11, 0), "11 things are waiting on you.");
    assert.equal(homeBaseSentence(240, 0), "240 things are waiting on you.");
  });

  it("adds what is in motion as a second sentence", () => {
    assert.equal(
      homeBaseSentence(0, 1),
      "Nothing is waiting on you. One task is in motion.",
    );
    assert.equal(
      homeBaseSentence(1, 2),
      "One thing is waiting on you. Two tasks are in motion.",
    );
    assert.equal(
      homeBaseSentence(5, 10),
      "Five things are waiting on you. Ten tasks are in motion.",
    );
    assert.equal(
      homeBaseSentence(2, 12),
      "Two things are waiting on you. 12 tasks are in motion.",
    );
  });
});

const session = (fields) => ({
  canContinue: false,
  canSend: false,
  latestTaskId: null,
  liveState: "saved",
  reason: null,
  routing: "saved_claude",
  sessionId: `opaque-${fields.selectionKey}`,
  title: "Claude Code session 1a2b3c4d",
  workspace: "app",
  workingFolder: "/work/app",
  ...fields,
});

const titled = (updatedAt, title) => ({
  available: true,
  preview: "",
  sessionId: `session-${updatedAt}`,
  title,
  updatedAt,
  visibleMessageCount: 2,
});

describe("homeBasePlaces", () => {
  it("keeps one row per folder and harness: the newest session wins", () => {
    const places = homeBasePlaces({
      conversations: [],
      sessions: {
        claude_code: [
          session({ selectionKey: "old", updatedAt: "2026-11-28T10:00:00Z" }),
          session({ selectionKey: "new", updatedAt: "2026-11-28T12:00:00Z" }),
          session({
            selectionKey: "elsewhere",
            updatedAt: "2026-11-28T11:00:00Z",
            workingFolder: "/other/app",
          }),
        ],
        codex: [
          session({ selectionKey: "codex", updatedAt: "2026-11-28T09:00:00Z" }),
        ],
      },
      titles: {},
    });
    assert.deepEqual(
      places.map((place) => [place.key, place.session.selectionKey]),
      [
        ["claude_code:/work/app", "new"],
        ["claude_code:/other/app", "elsewhere"],
        ["codex:/work/app", "codex"],
      ],
    );
  });

  it("orders sessions and conversations together, newest first, to the limit", () => {
    const places = homeBasePlaces({
      conversations: [
        {
          channelId: "luca",
          lastMessageAt: "2026-11-28T13:00:00Z",
          mark: { kind: "agent", key: "a".repeat(64) },
          name: "Luca",
        },
        {
          channelId: "quiet",
          lastMessageAt: "not a time",
          mark: { kind: "icon", icon: "room" },
          name: "Quiet",
        },
      ],
      limit: 2,
      sessions: {
        claude_code: [
          session({ selectionKey: "a", updatedAt: "2026-11-28T12:00:00Z" }),
          session({
            selectionKey: "b",
            updatedAt: "2026-11-28T14:00:00Z",
            workingFolder: "/b",
          }),
          session({ selectionKey: "timeless", updatedAt: null }),
        ],
      },
      titles: {},
    });
    assert.deepEqual(
      places.map((place) => place.key),
      ["claude_code:/b", "conversation:luca"],
    );
  });

  it("takes a title only where the Brain-connected list has one for that session", () => {
    const places = homeBasePlaces({
      conversations: [],
      sessions: {
        claude_code: [
          session({
            selectionKey: "titled",
            updatedAt: "2026-11-28T12:00:05.123456789+00:00",
          }),
          session({
            selectionKey: "untitled",
            updatedAt: "2026-11-28T11:00:00Z",
            workingFolder: "/b",
          }),
          session({
            selectionKey: "twin-1",
            updatedAt: "2026-11-28T10:00:00.100Z",
            workingFolder: "/c",
          }),
          session({
            selectionKey: "twin-2",
            updatedAt: "2026-11-28T10:00:00.900Z",
            workingFolder: "/d",
          }),
        ],
        codex: [
          session({ selectionKey: "codex", updatedAt: "2026-11-28T09:00:00Z" }),
        ],
      },
      titles: {
        claude_code: [
          titled("2026-11-28T12:00:05Z", "The memory link fix"),
          // Two sessions changed in this second: neither is named.
          titled("2026-11-28T10:00:00Z", "Ambiguous"),
        ],
        // The other harness's titles never name this one's sessions.
        codex: [titled("2026-11-28T12:00:05Z", "Codex only")],
      },
    });
    assert.deepEqual(
      places.map((place) => [place.session.selectionKey, place.title]),
      [
        ["titled", "The memory link fix"],
        ["untitled", null],
        ["twin-2", null],
        ["twin-1", null],
        ["codex", null],
      ],
    );
  });

  it("never shows a session's id", () => {
    const listed = [
      session({
        selectionKey: "harness-identity-9f",
        updatedAt: "2026-11-28T12:00:00Z",
      }),
      session({
        selectionKey: "harness-identity-7e",
        title: "Codex session 9ab62e3b",
        updatedAt: "2026-11-28T11:00:00Z",
        workingFolder: "/b",
        workspace: "b",
      }),
    ];
    const places = homeBasePlaces({
      conversations: [],
      sessions: { claude_code: listed },
      titles: {
        claude_code: [
          // A title that is only an id's label is no title.
          titled("2026-11-28T11:00:00Z", "Claude Code session 7e7e7e7e"),
        ],
      },
    });
    const drawn = places.flatMap((place) => [place.folder, place.title ?? ""]);
    for (const each of listed)
      for (const id of [each.sessionId, each.selectionKey, each.title])
        assert.ok(!drawn.some((words) => words.includes(id)), id);
    assert.ok(!drawn.some((words) => /session [0-9a-f]{8}/i.test(words)));
    assert.deepEqual(drawn, ["app", "", "b", ""]);
  });
});

describe("homeBaseOnThisMac", () => {
  const status = (label, readiness, authentication, executable = "/bin/x") => ({
    authentication,
    executable,
    label,
    lastVerifiedAt: null,
    readiness,
    reason: null,
    runtimeId: "claude_code",
    version: null,
  });

  it("names the ready ones and the ones that need a sign-in, in order", () => {
    assert.deepEqual(
      homeBaseOnThisMac([
        status("Claude Code", "ready", "ready"),
        status("Codex", "ready", "ready"),
        status("Kimi Code", "ready", "required"),
        status("Grok", "unavailable", "required", null),
        status("Hermes", "ready", "not_applicable"),
        status("OpenClaw", "degraded", "not_applicable"),
      ]),
      {
        ready: ["Claude Code", "Codex", "Hermes"],
        signIn: ["Kimi Code"],
      },
    );
    assert.deepEqual(homeBaseOnThisMac([]), { ready: [], signIn: [] });
  });
});

describe("homeBaseNowText", () => {
  it("keeps one line, its spaces single, nothing before or after", () => {
    assert.equal(
      homeBaseNowText("  Getting the beta\nready   to\tship  "),
      "Getting the beta ready to ship",
    );
    assert.equal(homeBaseNowText(" \n "), "");
  });

  it("keeps 80 characters at most, never ending on a space", () => {
    assert.equal(homeBaseNowText("x".repeat(100)), "x".repeat(80));
    assert.equal(homeBaseNowText(`${"y".repeat(79)} and on`), "y".repeat(79));
    assert.equal(homeBaseNowText("z".repeat(80)).length, 80);
  });
});

describe("homeBaseDrewOn", () => {
  // Saturday, November 28, 7:30 pm on this calendar.
  const now = new Date(2026, 10, 28, 19, 30).getTime();

  it("names the day within six days and the date beyond", () => {
    assert.equal(
      homeBaseDrewOn("Anima", "2026-11-28", now),
      "Anima drew this on Saturday.",
    );
    assert.equal(
      homeBaseDrewOn("Anima", "2026-11-22", now),
      "Anima drew this on Sunday.",
    );
    assert.equal(
      homeBaseDrewOn("Anima", "2026-11-21", now),
      "Anima drew this on November 21.",
    );
    assert.equal(
      homeBaseDrewOn(" Anima ", "2026-10-25", now),
      "Anima drew this on October 25.",
    );
  });

  it("reads the day on the reader's calendar, a day early nowhere", () => {
    // Read as midnight in London, the 25th would be the 24th here.
    const early = new Date(2026, 9, 25, 0, 30).getTime();
    assert.equal(
      homeBaseDrewOn("Anima", "2026-10-25", early),
      "Anima drew this on Sunday.",
    );
  });

  it("says nothing without a name or a real day", () => {
    assert.equal(homeBaseDrewOn("", "2026-10-25", now), null);
    assert.equal(homeBaseDrewOn("Anima", "October 25", now), null);
    assert.equal(homeBaseDrewOn("Anima", "2026-02-31", now), null);
  });
});
