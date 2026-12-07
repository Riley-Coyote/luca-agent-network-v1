import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildRailHomes } from "@/features/sidebar/lib/railHomes.ts";
import {
  homeBaseAway,
  homeBaseAwayKind,
  homeBaseConversations,
  homeBaseDrewOn,
  homeBaseGreeting,
  homeBaseNowText,
  homeBaseOnThisMac,
  homeBasePlaces,
  homeBaseSentence,
  homeBaseRoomName,
  homeBaseSince,
  homeBaseTalkLine,
  homeBaseTaskEnded,
  homeBaseWaiting,
  homeBaseWaitingSlice,
  homeBaseWhen,
} from "./homeBaseModel.ts";
import {
  KIND_DELETION,
  KIND_FORUM_COMMENT,
  KIND_FORUM_POST,
  KIND_GIT_ISSUE,
  KIND_GIT_PATCH,
  KIND_GIT_PULL_REQUEST,
  KIND_GIT_STATUS_CLOSED,
  KIND_GIT_STATUS_MERGED,
  KIND_GIT_STATUS_OPEN,
  KIND_JOB_ACCEPTED,
  KIND_JOB_ERROR,
  KIND_JOB_RESULT,
  KIND_REACTION,
  KIND_STREAM_MESSAGE,
  KIND_STREAM_MESSAGE_EDIT,
  KIND_STREAM_MESSAGE_V2,
} from "@/shared/constants/kinds.ts";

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

  it("gives no number for what waits when a list of it could not be loaded", () => {
    assert.equal(
      homeBaseSentence(null, 2),
      "Not everything waiting on you could be loaded. Two tasks are in motion.",
    );
    assert.equal(
      homeBaseSentence(null, 0),
      "Not everything waiting on you could be loaded.",
    );
  });

  it("leaves out what is in motion when the task list could not be read", () => {
    assert.equal(homeBaseSentence(3, null), "Three things are waiting on you.");
    assert.equal(
      homeBaseSentence(null, null),
      "Not everything waiting on you could be loaded.",
    );
  });
});

describe("homeBaseWaiting", () => {
  const all = (standing) => ({
    paused: standing,
    permissions: standing,
    projects: standing,
    proposals: standing,
    questions: standing,
  });

  it("is known once every list has answered or failed", () => {
    assert.deepEqual(homeBaseWaiting(all("answered"), false), {
      failed: [],
      known: true,
    });
    assert.deepEqual(
      homeBaseWaiting({ ...all("answered"), questions: "unanswered" }, false),
      { failed: [], known: false },
    );
    assert.deepEqual(
      homeBaseWaiting({ ...all("answered"), questions: "failed" }, false),
      { failed: ["questions"], known: true },
    );
    assert.deepEqual(homeBaseWaiting(all("failed"), false), {
      failed: ["permissions", "questions", "proposals", "projects", "paused"],
      known: true,
    });
  });

  it("counts a list still unanswered when the wait is over as failed", () => {
    assert.deepEqual(
      homeBaseWaiting({ ...all("answered"), paused: "unanswered" }, true),
      { failed: ["paused"], known: true },
    );
    assert.deepEqual(homeBaseWaiting(all("unanswered"), true), {
      failed: ["permissions", "questions", "proposals", "projects", "paused"],
      known: true,
    });
  });
});

describe("homeBaseWaitingSlice", () => {
  it("fills remaining Home slots with followed sessions after own asks", () => {
    assert.deepEqual(
      homeBaseWaitingSlice(["a", "b"], ["f1", "f2", "f3", "f4"], 5),
      {
        more: 1,
        shownFollowed: ["f1", "f2", "f3"],
        shownItems: ["a", "b"],
        total: 6,
      },
    );
  });

  it("shows followed sessions even when no own asks are waiting", () => {
    assert.deepEqual(homeBaseWaitingSlice([], ["f1", "f2"], 5), {
      more: 0,
      shownFollowed: ["f1", "f2"],
      shownItems: [],
      total: 2,
    });
  });

  it("counts overflow followed sessions in total and more when own asks fill the cap", () => {
    assert.deepEqual(
      homeBaseWaitingSlice(["1", "2", "3", "4", "5", "6"], ["f1", "f2"], 5),
      {
        more: 3,
        shownFollowed: [],
        shownItems: ["1", "2", "3", "4", "5"],
        total: 8,
      },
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
  // A session its app gave no title keeps the list's made-up label.
  title: "Claude Code session 1a2b3c4d",
  titled: false,
  workspace: "app",
  workingFolder: "/work/app",
  ...fields,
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
    });
    assert.deepEqual(
      places.map((place) => place.key),
      ["claude_code:/b", "conversation:luca"],
    );
  });

  it("names a session with no title of its own by its folder", () => {
    // Changed a moment apart, in the same second and the next: nothing of
    // one session ever names another.
    const places = homeBasePlaces({
      conversations: [],
      sessions: {
        claude_code: [
          session({
            selectionKey: "alpha",
            updatedAt: "2026-11-28T12:00:00.700456789+00:00",
            workingFolder: "/a",
            workspace: "alpha",
          }),
          session({
            selectionKey: "beta",
            title: "3f2a9c1e-6b7d-4e8f-9a0b-1c2d3e4f5a6b",
            updatedAt: "2026-11-28T12:00:01.200456789+00:00",
            workingFolder: "/b",
            workspace: "beta",
          }),
        ],
      },
    });
    assert.deepEqual(
      places.map((place) => [place.name, place.folder, "title" in place]),
      [
        ["beta", "beta", false],
        ["alpha", "alpha", false],
      ],
    );
  });

  it("names a session by the title its own app gave it", () => {
    const places = homeBasePlaces({
      conversations: [],
      sessions: {
        claude_code: [
          session({
            selectionKey: "renamed",
            title: "Fix the landing page",
            titled: true,
            updatedAt: "2026-11-28T12:00:00Z",
          }),
        ],
        codex: [
          session({
            selectionKey: "plain",
            updatedAt: "2026-11-28T11:00:00Z",
            workingFolder: "/b",
            workspace: "b",
          }),
        ],
      },
    });
    assert.deepEqual(
      places.map((place) => [place.name, place.folder]),
      [
        ["Fix the landing page", "app"],
        ["b", "b"],
      ],
    );
  });

  it("leaves a program's one-shot runs out", () => {
    const places = homeBasePlaces({
      conversations: [],
      sessions: {
        codex: [
          session({
            automated: true,
            selectionKey: "bot",
            title: "Draft a post",
            titled: true,
            updatedAt: "2026-11-28T13:00:00Z",
            workingFolder: "/bot",
            workspace: "bot",
          }),
          session({ selectionKey: "mine", updatedAt: "2026-11-28T12:00:00Z" }),
        ],
      },
    });
    assert.deepEqual(
      places.map((place) => [place.name, place.session.selectionKey]),
      [["app", "mine"]],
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
        // Untitled: the list's made-up label is an id, never drawn.
        title: "Codex session 9ab62e3b",
        updatedAt: "2026-11-28T11:00:00Z",
        workingFolder: "/b",
        workspace: "b",
      }),
    ];
    const places = homeBasePlaces({
      conversations: [],
      sessions: { claude_code: listed },
    });
    const drawn = places.map((place) => place.name);
    for (const each of listed)
      for (const id of [each.sessionId, each.selectionKey, each.title])
        assert.ok(!drawn.some((words) => words.includes(id)), id);
    assert.ok(!drawn.some((words) => /session [0-9a-f]{8}/i.test(words)));
    assert.deepEqual(drawn, ["app", "b"]);
  });
});

describe("homeBaseConversations", () => {
  const ME = "1".repeat(64);
  const LUCA = "a".repeat(64);
  const SAM = "5a".repeat(32);
  const ORION = "0e".repeat(32);
  const JUNO = "4b".repeat(32);
  const NAMELESS = "7f3a9c21e4b05d68".repeat(4);
  /** One of the rail's chats (chatListModel's ChatListItem). */
  const chat = (
    id,
    { at = null, label, name = "DM", type = "dm", others },
  ) => ({
    channel: {
      channelType: type,
      id,
      lastMessageAt: at,
      memberPubkeys: [ME, ...others],
      name,
      participantPubkeys: [ME, ...others],
      visibility: "private",
    },
    label: label ?? name,
    markPubkeys: [],
    participants: others,
  });
  const at = (minute) => `2026-11-28T19:${minute}:00Z`;
  const ghost = { id: "ghost", label: "Ghost app" };
  const homesOf = (items, more = {}) =>
    buildRailHomes({
      agents: [{ name: "Luca", pubkey: LUCA }],
      agentPubkeys: new Set([ORION]),
      items,
      names: new Map([
        [ORION, "Orion"],
        [JUNO, "Juno Park"],
      ]),
      primaryPubkey: LUCA,
      projectByChannelId: new Map([["design", ghost]]),
      projects: [ghost],
      ...more,
    });

  it("names and marks each as the rail does, a person in a person's mark", () => {
    const homes = homesOf([
      chat("luca", { at: at(20), label: "Luca", others: [LUCA] }),
      chat("plan", {
        at: at(21),
        name: "plan",
        others: [LUCA],
        type: "stream",
      }),
      chat("design", {
        at: at(22),
        name: "design",
        others: [],
        type: "stream",
      }),
      chat("orion", { at: at(23), label: "Orion", others: [ORION] }),
      chat("sam", { at: at(25), label: "Sam Rivera", others: [SAM] }),
      chat("nameless", { at: at(24), label: "7f3a9c21", others: [NAMELESS] }),
      chat("group", {
        at: at(26),
        label: "Juno Park, Sam Rivera",
        name: "Group DM (3)",
        others: [SAM, JUNO],
      }),
      chat("quiet", { name: "Quiet room", others: [], type: "stream" }),
    ]);
    // Luca's own, then Luca's session by its own name; a project's room by
    // its own; the agent known from its profile; the people, newest first;
    // the group by its members. Nothing said in the quiet room: not listed.
    assert.deepEqual(
      homeBaseConversations(homes).map((each) => [
        each.channelId,
        each.name,
        each.mark,
      ]),
      [
        ["luca", "Luca", { kind: "agent", key: LUCA }],
        ["plan", "plan", { kind: "agent", key: LUCA }],
        ["design", "design", { kind: "icon", icon: "project" }],
        ["orion", "Orion", { kind: "agent", key: ORION }],
        ["sam", "Sam Rivera", { kind: "icon", icon: "person" }],
        ["nameless", "Person", { kind: "icon", icon: "person" }],
        ["group", "Juno Park + Sam Rivera", { kind: "icon", icon: "room" }],
      ],
    );
  });

  it("never names a person by their key or a piece of it", () => {
    const named = (label) =>
      homeBaseConversations(
        homesOf([chat("x", { at: at(20), label, others: [NAMELESS] })]),
      )[0]?.name;
    for (const label of [
      "",
      NAMELESS,
      NAMELESS.slice(0, 8),
      NAMELESS.slice(0, 12).toUpperCase(),
      `${NAMELESS.slice(0, 8)}…${NAMELESS.slice(-4)}`,
    ])
      assert.equal(named(label), "Person", label);
    // A name of their own stays theirs, even one a key could spell.
    assert.equal(named("cafe0123"), "cafe0123");
    assert.equal(named("Dee"), "Dee");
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

describe("homeBaseSince and homeBaseWhen", () => {
  const now = new Date(2026, 10, 28, 19, 30).getTime();
  const at = (day, hour, minute) =>
    new Date(2026, 10, day, hour, minute).getTime();
  const clock = (when) =>
    new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
      .format(when)
      .toLowerCase();

  it("today, yesterday, within six days, then the date", () => {
    assert.equal(
      homeBaseSince(at(28, 18, 12), now),
      `since ${clock(at(28, 18, 12))}`,
    );
    assert.match(homeBaseSince(at(28, 18, 12), now), /^since 6:12\spm$/);
    assert.equal(
      homeBaseSince(at(27, 18, 12), now),
      `since yesterday, ${clock(at(27, 18, 12))}`,
    );
    assert.equal(
      homeBaseSince(at(27, 23, 59), now),
      `since yesterday, ${clock(at(27, 23, 59))}`,
    );
    assert.equal(
      homeBaseSince(at(22, 18, 12), now),
      `since Sunday, ${clock(at(22, 18, 12))}`,
    );
    assert.equal(homeBaseSince(at(21, 18, 12), now), "since Nov 21");
    assert.equal(homeBaseWhen(at(28, 0, 5), now), clock(at(28, 0, 5)));
  });
});

describe("homeBaseTaskEnded", () => {
  it("says each ending in its own words, the title in curly quotes", () => {
    const task = (state) => ({ state, summary: " Mapping the app " });
    assert.equal(
      homeBaseTaskEnded(task("succeeded"), "Luca"),
      "Luca finished “Mapping the app”",
    );
    assert.equal(
      homeBaseTaskEnded(task("failed"), "Luca"),
      "Luca could not finish “Mapping the app”",
    );
    assert.equal(
      homeBaseTaskEnded(task("interrupted"), "Luca"),
      "Luca could not finish “Mapping the app”",
    );
    assert.equal(
      homeBaseTaskEnded(task("stopped"), "Luca"),
      "“Mapping the app” was stopped",
    );
    for (const state of ["queued", "active", "stopping", "awaiting_native"])
      assert.equal(homeBaseTaskEnded(task(state), "Luca"), null);
  });

  it("keeps a quote mark inside the title, and cuts a long one inside the quotes", () => {
    assert.equal(
      homeBaseTaskEnded(
        { state: "succeeded", summary: 'Fix the "Run" button' },
        "Atlas",
      ),
      'Atlas finished “Fix the "Run" button”',
    );
    const long = "word ".repeat(40).trim();
    const said = homeBaseTaskEnded(
      { state: "succeeded", summary: long },
      "Atlas",
    );
    assert.equal(said, `Atlas finished “${long.slice(0, 95)}…”`);
  });
});

describe("homeBaseAwayKind", () => {
  it("rows for work changing state, a count for talk, nothing for the rest", () => {
    for (const kind of [
      KIND_GIT_PATCH,
      KIND_GIT_PULL_REQUEST,
      KIND_GIT_ISSUE,
      KIND_GIT_STATUS_OPEN,
      KIND_GIT_STATUS_MERGED,
      KIND_GIT_STATUS_CLOSED,
      KIND_FORUM_POST,
      KIND_JOB_RESULT,
      KIND_JOB_ERROR,
    ])
      assert.equal(homeBaseAwayKind(kind), "work", `kind ${kind}`);
    for (const kind of [
      KIND_STREAM_MESSAGE,
      KIND_STREAM_MESSAGE_V2,
      KIND_FORUM_COMMENT,
    ])
      assert.equal(homeBaseAwayKind(kind), "talk", `kind ${kind}`);
    for (const kind of [
      KIND_STREAM_MESSAGE_EDIT,
      KIND_REACTION,
      KIND_DELETION,
      KIND_JOB_ACCEPTED,
      31_999,
    ])
      assert.equal(homeBaseAwayKind(kind), null, `kind ${kind}`);
  });
});

describe("homeBaseAway", () => {
  const since = 1_000_000;
  const task = (taskId, state, completedAt, residentPubkey = "AA") => ({
    completedAt:
      completedAt === null ? null : new Date(completedAt).toISOString(),
    residentPubkey,
    state,
    summary: `Task ${taskId}`,
    taskId,
    updatedAt: new Date(completedAt ?? since + 5).toISOString(),
  });
  const pr = (key, at, author = "bb") => ({
    at,
    author,
    hit: null,
    key,
    kind: KIND_GIT_PULL_REQUEST,
    room: null,
    summary: "Smaller images · engineering",
    title: `${author} opened a pull request`,
  });
  const said = (key, at, room, author = "bb", kind = KIND_STREAM_MESSAGE) => ({
    at,
    author,
    hit: null,
    key,
    kind,
    room,
    summary: "Said something",
    title: `${author} posted a message`,
  });
  const names = { aa: "Luca", bb: "Wren" };
  const nameOf = (pubkey) => names[pubkey] ?? pubkey;
  const design = { id: "r-design", name: "design" };
  const general = { id: "r-general", name: "general" };

  it("holds the work that ended after since, newest first, and nothing still running", () => {
    const { rows } = homeBaseAway({
      lines: [pr("record:1", since + 300), pr("record:old", since)],
      nameOf,
      owner: null,
      since,
      tasks: [
        task("a", "succeeded", since + 100),
        task("b", "failed", since + 400),
        task("c", "active", null),
        task("d", "awaiting_native", null),
        task("e", "stopped", since - 1),
      ],
      until: null,
    });
    assert.deepEqual(
      rows.map((row) => [row.kind, row.sentence, row.who, row.about]),
      [
        ["task", "Luca could not finish “Task b”", "aa", null],
        [
          "record",
          "bb opened a pull request",
          "bb",
          "Smaller images · engineering",
        ],
        ["task", "Luca finished “Task a”", "aa", null],
      ],
    );
  });

  it("once he is back, ends where he came back", () => {
    const { rows, talk } = homeBaseAway({
      lines: [
        pr("record:1", since + 300),
        said("record:2", since + 301, design),
      ],
      nameOf,
      owner: null,
      since,
      tasks: [
        task("a", "succeeded", since + 100),
        task("b", "failed", since + 400),
      ],
      until: since + 300,
    });
    assert.deepEqual(
      rows.map((row) => row.key),
      ["record:1", "task:a"],
    );
    assert.equal(talk.count, 0);
  });

  it("never holds his own doing, nor counts his own words", () => {
    const { rows, talk } = homeBaseAway({
      lines: [
        pr("record:mine", since + 300, "cc"),
        said("record:said", since + 301, design, "cc"),
      ],
      nameOf,
      owner: "CC",
      since,
      tasks: [],
      until: null,
    });
    assert.deepEqual(rows, []);
    assert.equal(talk.count, 0);
  });

  it("counts talk, never lists it, and leaves the rest out altogether", () => {
    const { rows, talk } = homeBaseAway({
      lines: [
        said("record:1", since + 10, design),
        said("record:2", since + 30, general),
        said("record:3", since + 20, design, "bb", KIND_FORUM_COMMENT),
        said("record:4", since + 40, null),
        said("record:5", since + 50, design, "bb", KIND_STREAM_MESSAGE_EDIT),
        said("record:6", since + 60, design, "bb", KIND_REACTION),
        said("record:7", since + 70, design, "bb", KIND_JOB_ACCEPTED),
        said("record:8", since + 80, design, "bb", 31_999),
      ],
      nameOf,
      owner: null,
      since,
      tasks: [],
      until: null,
    });
    assert.deepEqual(rows, []);
    // Four said; general's newest is newer than design's.
    assert.deepEqual(talk, {
      count: 4,
      moreRooms: 0,
      rooms: [general, design],
    });
  });

  it("names three rooms at most, newest first, and no room without a name", () => {
    const room = (n) => ({ id: `r-${n}`, name: `room ${n}` });
    const { talk } = homeBaseAway({
      lines: [
        said("record:1", since + 10, room(1)),
        said("record:2", since + 20, room(2)),
        said("record:3", since + 30, room(3)),
        said("record:4", since + 40, room(4)),
        said("record:5", since + 50, room(5)),
        said("record:6", since + 60, { id: "r-unknown", name: "" }),
      ],
      nameOf,
      owner: null,
      since,
      tasks: [],
      until: null,
    });
    assert.deepEqual(talk, {
      count: 6,
      moreRooms: 2,
      rooms: [room(5), room(4), room(3)],
    });
  });
});

describe("homeBaseTalkLine", () => {
  const words = (talk) =>
    homeBaseTalkLine(talk)
      ?.map((part) => (typeof part === "string" ? part : `[${part.name}]`))
      .join("") ?? null;
  const room = (name) => ({ id: `r-${name}`, name });

  it("says the count and names each room", () => {
    assert.equal(words({ count: 0, moreRooms: 0, rooms: [] }), null);
    assert.equal(
      words({ count: 1, moreRooms: 0, rooms: [room("design")] }),
      "1 message in [design]",
    );
    assert.equal(
      words({
        count: 2,
        moreRooms: 0,
        rooms: [room("design"), room("general")],
      }),
      "2 messages in [design] and [general]",
    );
    assert.equal(
      words({
        count: 5,
        moreRooms: 0,
        rooms: [room("design"), room("engineering"), room("general")],
      }),
      "5 messages in [design], [engineering] and [general]",
    );
    assert.equal(
      words({
        count: 9,
        moreRooms: 2,
        rooms: [room("a"), room("b"), room("c")],
      }),
      "9 messages in [a], [b], [c] and 2 others",
    );
    assert.equal(
      words({
        count: 4,
        moreRooms: 1,
        rooms: [room("a"), room("b"), room("c")],
      }),
      "4 messages in [a], [b], [c] and 1 other",
    );
    assert.equal(words({ count: 5, moreRooms: 0, rooms: [] }), "5 messages");
  });
});

describe("homeBaseRoomName", () => {
  const owner = "ee";
  const agents = new Set(["aa", "bb"]);
  const nameOf = (key) => ({ aa: "Luca", bb: "Wren" })[key] ?? key;
  const dm = (participantPubkeys, memberPubkeys = []) => ({
    channelType: "dm",
    memberPubkeys,
    participantPubkeys,
  });
  const say = (channel, name = "Luca + You") =>
    homeBaseRoomName({ agents, channel, name, nameOf, owner });

  it("names a chat between him and one agent as a person would", () => {
    assert.equal(say(dm(["AA", "EE"])), "your chat with Luca");
    assert.equal(say(dm([], ["ee", "bb"])), "your chat with Wren");
  });

  it("keeps every other conversation's own name", () => {
    // Him and a person; two agents and him; agents without him.
    assert.equal(say(dm(["cc", "ee"]), "Charlie"), "Charlie");
    assert.equal(say(dm(["aa", "bb", "ee"]), "Luca + Wren"), "Luca + Wren");
    assert.equal(say(dm(["aa", "bb"]), "Luca + Wren"), "Luca + Wren");
    // A room, and a conversation Home does not hold.
    assert.equal(
      say(
        {
          channelType: "stream",
          memberPubkeys: ["aa", "ee"],
          participantPubkeys: [],
        },
        "general",
      ),
      "general",
    );
    assert.equal(say(undefined, "design"), "design");
    assert.equal(
      homeBaseRoomName({
        agents,
        channel: dm(["aa", "ee"]),
        name: "Luca + You",
        nameOf,
        owner: null,
      }),
      "Luca + You",
    );
  });

  it("reads in the line as it should", () => {
    const words = (talk) =>
      homeBaseTalkLine(talk)
        ?.map((part) => (typeof part === "string" ? part : `[${part.name}]`))
        .join("");
    const room = (name) => ({ id: `r-${name}`, name });
    assert.equal(
      words({ count: 1, moreRooms: 0, rooms: [room("your chat with Luca")] }),
      "1 message in [your chat with Luca]",
    );
    assert.equal(
      words({
        count: 3,
        moreRooms: 0,
        rooms: [room("general"), room("design"), room("your chat with Luca")],
      }),
      "3 messages in [general], [design] and [your chat with Luca]",
    );
  });
});
