import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

import {
  createHarnessDashboardFixture,
  type HarnessDashboardFixture,
} from "../../../src/testing/harnessDashboardFixture";
import {
  KIND_DELETION,
  KIND_FORUM_POST,
  KIND_GIT_ISSUE,
  KIND_GIT_PATCH,
  KIND_GIT_PULL_REQUEST,
  KIND_JOB_ACCEPTED,
  KIND_JOB_RESULT,
  KIND_REACTION,
  KIND_STREAM_MESSAGE_EDIT,
} from "../../../src/shared/constants/kinds";
import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-66, Home slice 1: the top of the page becomes true. The real page under
 * the `home-base` override with the shell's frame on, from seeded records in
 * the mock build: every kind of waiting row, native sessions with and without
 * a real title (two in one folder), conversations, work in motion; and the
 * real calm page. Since WP-67 the headline is the person's own Now (empty
 * here: the question), and the greeting and the sentence are its standfirst.
 * Stills land in HOME_BASE_SHOTS, measures in its `proof`.
 */

const SHOTS = process.env.HOME_BASE_SHOTS ?? "test-results/home-base-real";
const PROOF = path.join(SHOTS, "proof");
const CLOCK = new Date("2026-11-28T19:30:00");
const T = CLOCK.getTime();
const LUCA = "a".repeat(64);
const ATLAS = "b".repeat(64);
const WREN = "c".repeat(64);
const GENERAL = "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50";
/** The mock's paging fixtures: rooms no person keeps. */
const FIXTURE_ROOMS = ["all-replies", "deep-history"];

type Mode = "dark" | "light";

test.use({ actionTimeout: 15_000, trace: "off", video: "off" });
test.describe.configure({ timeout: 240_000 });

const ago = (minutes: number) => new Date(T - minutes * 60_000).toISOString();
/** A native list's time: the file's, to the nanosecond. */
const nanos = (minutes: number) =>
  ago(minutes).replace(/\.(\d{3})Z$/, ".$1456789+00:00");
/** The Brain-connected list's time for the same file: to the second. */
const seconds = (minutes: number) => ago(minutes).replace(/\.\d{3}Z$/, "Z");

function measure(key: string, value: unknown) {
  mkdirSync(PROOF, { recursive: true });
  writeFileSync(
    path.join(PROOF, `${key}.json`),
    JSON.stringify(value, null, 2),
  );
}

const sha = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

/** The release line: every base is kept from a build of it, and the answers
 *  beside this spec are named for it. */
const RELEASE = "df36e79d7";

/** The commit of the build a base run is served from, as its runner names it
 *  in HOME_BASE_COMMIT. Required: a base kept from the wrong build compares
 *  a build with itself and passes (WP-70). */
function servedCommit() {
  const commit = process.env.HOME_BASE_COMMIT ?? "";
  if (!/^[0-9a-f]{7,40}$/.test(commit))
    throw new Error(
      "A base run names the commit of the build it is served from in HOME_BASE_COMMIT.",
    );
  return commit;
}

/** Keeps a base in the proof folder, with the commit it was kept from. */
function keepBase(key: string, value: unknown) {
  measure(key, { commit: servedCommit(), value });
}

/** A base kept by `keepBase`. Fails when there is none, or when it was kept
 *  from any build but one of `from`. */
function readBase<T>(key: string, from = RELEASE): T {
  const file = path.join(PROOF, `${key}.json`);
  if (!existsSync(file))
    throw new Error(
      `No base at ${file}: keep it first from a build of ${from}.`,
    );
  const kept = JSON.parse(readFileSync(file, "utf8")) as {
    commit?: string;
    value?: T;
  };
  const commit = kept.commit ?? "";
  if (
    commit.length < 7 ||
    !(commit.startsWith(from) || from.startsWith(commit))
  )
    throw new Error(
      `${file} was kept from ${commit || "a build it does not name"}, not ${from}.`,
    );
  return kept.value as T;
}

const AGENTS = [
  {
    channelNames: ["general"],
    name: "Luca",
    personaId: "builtin:fizz",
    pubkey: LUCA,
    status: "running" as const,
  },
  { name: "Atlas", pubkey: ATLAS, status: "running" as const },
  { name: "Wren", pubkey: WREN, status: "running" as const },
];

const permission = (pendingId: string, title: string) => ({
  pendingId,
  request: {
    acp_request_id: `acp-${pendingId}`,
    action_preview: "./scripts/release.sh --dry-run",
    conversation_id: GENERAL,
    options: [
      { kind: "allow_once", name: "Allow once", option_id: "allow" },
      { kind: "reject_once", name: "Reject", option_id: "reject" },
    ],
    protocol: "luca.managed.permission.v1" as const,
    resident_pubkey: ATLAS,
    session_epoch: 1,
    title,
    turn_id: `turn-${pendingId}`,
  },
});

const proposal = (
  proposalId: string,
  minutes: number,
  summary: string,
  runtimeFamily: "claude_code" | "codex",
) => ({
  channelName: "general",
  createdAt: ago(minutes),
  proposalId,
  residentPubkey: LUCA,
  runtimeFamily,
  summary,
});

/** One of every kind that feeds Needs you, in Needs you's own order (the
 *  undated first, then newest), and a sixth, the oldest, beyond the five. */
const WAITING = {
  exchanges: [
    {
      bucket: 3,
      channelName: "design",
      deadline: Math.floor((T + 20 * 60_000) / 1000),
      exchangeId: "2".repeat(64),
      members: [LUCA, WREN],
      openedBy: LUCA,
      phase: "paused" as const,
      rootEventId: "e5".repeat(32),
      spent: 3,
    },
  ],
  managedInputs: [
    {
      channelName: "design",
      pendingId: "question-word",
      request: {
        fields: [
          {
            description: null,
            key: "word",
            kind: "single" as const,
            label: "Which word",
            options: [
              { description: null, label: "Preview", value: "preview" },
              { description: null, label: "Beta", value: "beta" },
            ],
            required: true,
          },
        ],
        message: "Should the Tidepool page say preview or beta?",
        resident_pubkey: WREN,
      },
    },
  ],
  managedPermissions: [
    permission("permission-release", "Run the release script"),
  ],
  projectProposals: [
    {
      channelName: "general",
      createdAt: ago(20),
      projectName: "Ghost app",
      purpose: "Plan the Ghost app's first release.",
      requestId: "project-ghost",
      residentPubkey: LUCA,
    },
  ],
  runtimeTaskProposals: [
    proposal(
      "proposal-notes",
      5,
      "Update the release notes for beta 7",
      "claude_code",
    ),
    proposal(
      "proposal-images",
      40,
      "Make the landing page's images smaller",
      "codex",
    ),
  ],
};

/** The answers each kind offers in Activity's Needs you (shell-activity
 *  spec, NeedsYouCard), here on Home. */
const ANSWERS = {
  exchange: ["Stop here", "Let them go on"],
  permission: ["Deny", "Allow once"],
  project: ["Not now", "Create"],
  proposal: ["Not now", "Run"],
  question: ["Preview", "Beta", "Send", "Skip"],
};

const SESSION = {
  canContinue: false,
  canSend: false,
  latestTaskId: null,
  liveState: "saved" as const,
  reason: null,
  routing: "saved_claude" as const,
};

/** Native sessions: two in one folder, one with a real title, one in
 *  another folder, one in Codex; and three tasks, two in motion. */
function harness(): HarnessDashboardFixture {
  const fixture = createHarnessDashboardFixture();
  const folder = (name: string) => `/synthetic/work/${name}`;
  fixture.lists.claude_code.sessions = [
    {
      ...SESSION,
      selectionKey: "stable-home-claude-memory",
      sessionId: "home-claude-memory",
      title: "Claude Code session 4f1e9a2c",
      updatedAt: nanos(2),
      workingFolder: folder("luca-agent-network-v1"),
      workspace: "luca-agent-network-v1",
    },
    {
      ...SESSION,
      selectionKey: "stable-home-claude-older",
      sessionId: "home-claude-older",
      title: "Claude Code session 0b7d3e11",
      updatedAt: nanos(130),
      workingFolder: folder("luca-agent-network-v1"),
      workspace: "luca-agent-network-v1",
    },
    {
      ...SESSION,
      selectionKey: "stable-home-claude-landing",
      sessionId: "home-claude-landing",
      title: "Claude Code session 9c2a6f40",
      updatedAt: nanos(200),
      workingFolder: folder("polyphonic-landing"),
      workspace: "polyphonic-landing",
    },
  ];
  fixture.lists.codex.sessions = [
    {
      ...SESSION,
      routing: "codex_app",
      selectionKey: "stable-home-codex-engine",
      sessionId: "home-codex-engine",
      title: "Codex session 7e5d1c08",
      updatedAt: nanos(4),
      workingFolder: folder("mnemos-engine-page"),
      workspace: "mnemos-engine-page",
    },
  ];
  fixture.transcripts = Object.fromEntries(
    [
      ...fixture.lists.claude_code.sessions,
      ...fixture.lists.codex.sessions,
    ].map((session) => [
      session.sessionId,
      {
        messages: [],
        sessionId: session.sessionId,
        title: session.title,
        truncated: false,
        usage: null,
      },
    ]),
  );
  const [working, native, done] = fixture.tasks;
  fixture.tasks = [
    {
      ...working,
      startedAt: ago(12),
      summary: "Mapping the app",
      taskId: "home-task-mapping",
      updatedAt: ago(1),
    },
    {
      ...native,
      // Picked up four minutes ago and still followed: work in motion
      // (WP-80). A follow that ended is not in motion.
      nativeFollowEnded: undefined,
      nativeProgress: { step: "picked_up", at: T - 4 * 60_000 },
      startedAt: ago(30),
      summary: "Follow up in the engine page",
      taskId: "home-task-native",
      updatedAt: ago(4),
    },
    { ...done, taskId: "home-task-done" },
  ];
  return fixture;
}

/** One of the Brain-connected list's sessions: its own id, its title, and
 *  when its file last changed, to the second. */
const connected = (sessionId: string, title: string, updatedAt: string) => ({
  available: true,
  preview: "",
  sessionId,
  title,
  updatedAt,
  visibleMessageCount: 4,
});

/** The Brain-connected list: a title for a file changed in the same second
 *  as the newest Claude Code session. The two lists name their files by
 *  different ids, so nothing says it is that session's: it is never shown. */
const TITLES = {
  runtimeId: "claude_code",
  sessions: [
    connected("session-connected-memory", "The memory link fix", seconds(2)),
  ],
  sourceStatus: "current",
  totalSessionCount: 1,
  truncated: false,
};

/** A uuid, anywhere in what the page says. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** How the mock answers some commands (WP-68). */
type Lists = {
  /** Commands whose answers are held back until this many ms after the
   *  page began: every call made before then answers then. */
  hold?: Record<string, number>;
  /** Commands that fail until they are answered. */
  fail?: string[];
  /** Commands that never answer until they are answered. */
  never?: string[];
};

/** The mock installs its invoke on this object (mockIPC); each call of a
 *  command named here is held, failed or kept waiting, and every call is
 *  counted. `window.__LISTS__.answer(command)` lets one answer from then on
 *  and releases the calls kept waiting; `keep(command)` keeps its calls
 *  waiting from then on (WP-68 round 3). A read of the signed record goes
 *  to the relay, not to a command, and is named `signed record` (WP-69
 *  round 4). */
async function controlLists(page: Page, lists: Lists) {
  await page.addInitScript(
    ({
      fail = [],
      hold = {},
      never = [],
      recordKind,
    }: Lists & { recordKind: number }) => {
      type Invoke = (...call: unknown[]) => Promise<unknown>;
      // As the mock tells its own signed-record read apart: a history REQ
      // naming minds, in no conversation, for the record's kinds.
      const recordRead = (payload: unknown) => {
        try {
          const sent = (payload as { message?: { data?: string } } | undefined)
            ?.message?.data;
          const [type, subId, filter] = JSON.parse(sent ?? "[]") as [
            string,
            string,
            Record<string, unknown> | undefined,
          ];
          const authors = filter?.authors;
          const kinds = filter?.kinds;
          return (
            type === "REQ" &&
            !String(subId).startsWith("live-") &&
            Array.isArray(authors) &&
            authors.length > 0 &&
            !filter?.["#h"] &&
            !filter?.["#a"] &&
            !filter?.["#e"] &&
            !filter?.ids &&
            Array.isArray(kinds) &&
            kinds.includes(recordKind)
          );
        } catch {
          return false;
        }
      };
      let inner: Invoke = () => Promise.reject(new Error("No mock yet."));
      const failing = new Set(fail);
      const waiting = new Set(never);
      const kept = new Map<string, Array<() => void>>();
      const calls: Record<string, number> = {};
      (window as Window & { __LISTS__?: unknown }).__LISTS__ = {
        answer(command: string) {
          failing.delete(command);
          waiting.delete(command);
          for (const go of kept.get(command) ?? []) go();
          kept.delete(command);
        },
        calls,
        keep(command: string) {
          failing.delete(command);
          waiting.add(command);
        },
      };
      const internals = {};
      Object.defineProperty(internals, "invoke", {
        configurable: true,
        get:
          (): Invoke =>
          (command, ...rest) => {
            // A listener is named by its event, so that one can be kept
            // waiting on its own (WP-68 round 3).
            const name =
              command === "plugin:event|listen"
                ? `listen ${(rest[0] as { event?: string } | undefined)?.event}`
                : command === "plugin:websocket|send" && recordRead(rest[0])
                  ? "signed record"
                  : // Each app's session list on its own (WP-69 round 6).
                    command === "list_harness_sessions"
                    ? `list_harness_sessions ${(rest[0] as { runtimeFamily?: string } | undefined)?.runtimeFamily}`
                    : String(command);
            calls[name] = (calls[name] ?? 0) + 1;
            const call = () => inner(command, ...rest);
            if (failing.has(name))
              return Promise.reject(new Error(`${name} could not be read.`));
            if (waiting.has(name))
              return new Promise<void>((go) =>
                kept.set(name, [...(kept.get(name) ?? []), go]),
              ).then(call);
            const wait = (hold[name] ?? 0) - performance.now();
            return wait > 0
              ? new Promise((done) => setTimeout(done, wait)).then(call)
              : call();
          },
        set: (invoke: Invoke) => {
          inner = invoke;
        },
      });
      (
        window as Window & { __TAURI_INTERNALS__?: object }
      ).__TAURI_INTERNALS__ = internals;
    },
    { ...lists, recordKind: KIND_GIT_ISSUE },
  );
}

/** When Home sets its own second, read on the clock that second runs on
 *  (WP-68 round 4). As it first draws, Home sets its eight seconds and then
 *  its one second, one straight after the other: each time a one second
 *  follows an eight, the clock is read as it is set. Reading it brings
 *  Playwright's clock up to the real time first, so the second runs from
 *  the moment it was set, as a browser's own does, and no load can come
 *  between the two. */
async function keepHomeSecond(page: Page) {
  await page.addInitScript(() => {
    const seconds: number[] = [];
    (window as Window & { __HOME_SECOND__?: number[] }).__HOME_SECOND__ =
      seconds;
    const set = window.setTimeout.bind(window);
    let last: number | undefined;
    window.setTimeout = ((
      handler: TimerHandler,
      timeout?: number,
      ...rest: unknown[]
    ) => {
      const at = performance.now();
      if (timeout === 1000 && last === 8000) seconds.push(at);
      last = timeout;
      return set(handler, timeout, ...rest);
    }) as typeof window.setTimeout;
  });
}

type Boot = Lists & {
  agents?: typeof AGENTS;
  fixture?: HarnessDashboardFixture | null;
  height?: number;
  mode?: Mode;
  /** The person's own name, there before Home first draws (WP-68 round 2):
   *  given to the mock as soon as the mock is made. */
  name?: string;
  /** Where the app opens, if not on Home (WP-68 round 3). */
  start?: string;
  /** Others known from their profiles: people, and agents not on this Mac. */
  profiles?: {
    displayName: string | null;
    isAgent?: boolean;
    pubkey: string;
  }[];
  /** Pixels to a point (2 unless given; 3 for a close look). */
  scale?: number;
  /** Motion as the person's Mac allows it (reduced unless given; WP-70). */
  motion?: boolean;
  /** Keep when Home sets its own second (WP-68 round 4). */
  second?: boolean;
  waiting?: Record<string, unknown>;
  /** Keep what Home does as it arrives (WP-68). */
  watch?: boolean;
  width?: number;
};

async function boot(
  browser: Browser,
  {
    agents = AGENTS,
    fail,
    fixture = harness(),
    height = 800,
    hold,
    mode = "dark",
    motion = false,
    name,
    never,
    profiles,
    scale = 2,
    second = false,
    start = "/dashboard",
    waiting = WAITING,
    watch = false,
    width = 1280,
  }: Boot = {},
) {
  const context = await browser.newContext({
    colorScheme: mode,
    deviceScaleFactor: scale,
    reducedMotion: motion ? "no-preference" : "reduce",
    viewport: { width, height },
  });
  await context.clock.install({ time: CLOCK });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  if (hold || fail || never) await controlLists(page, { fail, hold, never });
  if (watch) await watchArrival(page);
  if (second) await keepHomeSecond(page);
  if (name)
    await page.addInitScript((name: string) => {
      let invoke: Mock | undefined;
      Object.defineProperty(window, "__BUZZ_E2E_INVOKE_MOCK_COMMAND__", {
        configurable: true,
        get: () => invoke,
        set: (made: Mock) => {
          invoke = made;
          void made("update_profile", { displayName: name });
        },
      });
    }, name);
  await installMockBridge(page, {
    managedAgents: agents.map((agent) => ({ ...agent })),
    ...(profiles ? { searchProfiles: profiles } : {}),
    ...waiting,
  });
  await page.addInitScript(
    ({ fixture, key, light }) => {
      const overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      overrides["shell-frame"] = true;
      overrides["home-base"] = true;
      localStorage.setItem(key, JSON.stringify(overrides));
      localStorage.setItem("buzz-theme", light ? "paper" : "vitesse-black");
      localStorage.setItem("buzz-follow-system", "false");
      if (fixture)
        (
          window as Window & { __BUZZ_E2E_HARNESS_DASHBOARD__?: unknown }
        ).__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
      // When the page, its sentence and its first section first appear.
      const seen: Record<string, number> = {};
      (window as Window & { __HOME_SEEN__?: unknown }).__HOME_SEEN__ = seen;
      new MutationObserver(() => {
        const at = performance.now();
        for (const [name, selector] of [
          ["page", "[data-testid='home-base']"],
          ["headline", ".pf-home-base-now"],
          ["sentence", ".pf-home-base-sentence"],
          ["section", ".pf-home-base-section"],
        ])
          if (!(name in seen) && document.querySelector(selector))
            seen[name] = at;
      }).observe(document, { childList: true, subtree: true });
    },
    { fixture, key: FEATURE_OVERRIDES_STORAGE_KEY, light: mode === "light" },
  );
  await expect(async () => {
    await page.goto(`/#${start}`);
    await expect(
      start === "/dashboard"
        ? page.getByTestId("home-base")
        : page.locator("[data-shell-rail]"),
    ).toBeVisible({ timeout: 20_000 });
  }).toPass({ timeout: 60_000 });
  return { context, errors, page };
}

type Mock = (command: string, input?: unknown) => Promise<unknown>;

/** What a person would already have: their name, and their conversation
 *  with Luca (where the native lists are read from), last spoken in three
 *  minutes ago; never the mock's paging rooms. The calm page has no
 *  conversation with anything said in it. Returns Luca's conversation. */
async function settle(
  page: Page,
  {
    calm = false,
    titles = TITLES,
  }: { calm?: boolean; titles?: typeof TITLES } = {},
) {
  const luca = await page.evaluate(
    async ({ calm, luca, rooms, said, titles }) => {
      const runtime = window as typeof window & {
        __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: Mock;
        __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
          channelId: string;
          content: string;
          createdAt: number;
          pubkey: string;
        }) => unknown;
        __BUZZ_E2E_QUERY_CLIENT__?: {
          invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
          setQueryData: (key: string[], value: unknown) => void;
        };
      };
      const mock = runtime.__BUZZ_E2E_INVOKE_MOCK_COMMAND__;
      const client = runtime.__BUZZ_E2E_QUERY_CLIENT__;
      if (!mock || !client) throw new Error("The mock bridge is unavailable.");
      await mock("update_profile", { displayName: "Riley" });
      const channels = (await mock("get_channels")) as {
        id: string;
        last_message_at: string | null;
        name: string;
      }[];
      for (const channel of channels)
        if (channel.last_message_at && (calm || rooms.includes(channel.name)))
          await mock("archive_channel", { channelId: channel.id });
      let dm: string | null = null;
      if (!calm) {
        dm = ((await mock("open_dm", { pubkeys: [luca] })) as { id: string })
          .id;
        runtime.__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
          channelId: dm,
          content:
            "The landing page builds again. The notes are in the folder.",
          createdAt: said,
          pubkey: luca,
        });
        client.setQueryData(
          ["connected-runtime-sessions", "claude_code"],
          titles,
        );
      }
      await client.invalidateQueries({ queryKey: ["profile"] });
      await client.invalidateQueries({ queryKey: ["channels"] });
      return dm;
    },
    {
      calm,
      luca: LUCA,
      rooms: FIXTURE_ROOMS,
      // Three minutes before the clock began, as every seeded time is.
      said: Math.floor((T - 3 * 60_000) / 1000),
      titles,
    },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(800);
  await waitForAnimations(page);
  return luca;
}

async function commands(page: Page, wanted: string) {
  return page.evaluate(
    (wanted) =>
      (
        (
          window as typeof window & {
            __BUZZ_E2E_COMMAND_PAYLOADS__?: {
              command: string;
              payload: unknown;
            }[];
          }
        ).__BUZZ_E2E_COMMAND_PAYLOADS__ ?? []
      )
        .filter((entry) => entry.command === wanted)
        .map((entry) => entry.payload),
    wanted,
  );
}

/** Everything the page says, row by row, and every name a screen reader
 *  would hear, with the session ids it must never show. */
async function read(page: Page) {
  return page.evaluate(() => {
    const base = document.querySelector<HTMLElement>(
      "[data-testid='home-base']",
    );
    if (!base) throw new Error("Home is not drawn.");
    const text = (el: Element | null) =>
      el?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const sections = [
      ...base.querySelectorAll<HTMLElement>(".pf-home-base-section"),
    ].map((section) => ({
      label: text(section.querySelector("h2")),
      rows: [...section.querySelectorAll(":scope > ul > li")].map((row) => ({
        face: row.querySelector<HTMLElement>("[data-face]")?.dataset.face,
        // The line drawing a face is, by its lucide name ("hash", "folder").
        icon:
          /lucide-([a-z-]+)/.exec(
            row.querySelector("[data-face] svg")?.getAttribute("class") ?? "",
          )?.[1] ?? null,
        key: row.querySelector<HTMLElement>("[data-agent-key]")?.dataset
          .agentKey,
        kind: (row as HTMLElement).dataset.needsKind ?? null,
        lead: text(row.querySelector(".pf-home-base-lead")),
        rest: row.querySelector(".pf-home-base-rest")
          ? text(row.querySelector(".pf-home-base-rest"))
          : null,
        name: row.querySelector("button")?.getAttribute("aria-label") ?? "",
        text: text(row.querySelector("button")),
        answers: [...row.querySelectorAll(".luca-ask-answers button")].map(
          (button) => text(button),
        ),
        stop: text(row.querySelector(".pf-home-base-actions")),
      })),
      more: [...section.querySelectorAll(":scope > :not(h2):not(ul)")].map(
        text,
      ),
    }));
    const spoken = [...base.querySelectorAll("[aria-label], [title]")].flatMap(
      (el) => [
        el.getAttribute("aria-label") ?? "",
        el.getAttribute("title") ?? "",
      ],
    );
    return {
      day: text(base.querySelector(".pf-home-base-day")),
      headline: text(base.querySelector(".pf-home-base-now")),
      standfirst: text(base.querySelector(".pf-home-base-read")),
      sentence: text(base.querySelector(".pf-home-base-sentence")),
      sections,
      mac: [...base.querySelectorAll(":scope > .pf-home-base-mac")].map(text),
      all: text(base),
      spoken,
    };
  });
}

/** How many session ids the page shows or says: the native list's own
 *  labels, its opaque ids and its selection keys. */
function idsShown(page: Awaited<ReturnType<typeof read>>) {
  const fixture = harness();
  const ids = [
    ...fixture.lists.claude_code.sessions,
    ...fixture.lists.codex.sessions,
  ].flatMap((session) => [
    session.title,
    session.sessionId,
    session.selectionKey,
  ]);
  const said = [page.all, ...page.spoken];
  return (
    ids.filter((id) => said.some((words) => words.includes(id))).length +
    said.filter(
      (words) => /session [0-9a-f]{8}/i.test(words) || UUID.test(words),
    ).length
  );
}

/** The inks a row reads in, against Home's own ground. */
async function inks(page: Page) {
  return page.evaluate(() => {
    const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (channels: number[]) =>
      channels
        .slice(0, 3)
        .map((value) => {
          const channel = value / 255;
          return channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4;
        })
        .reduce(
          (total, value, index) =>
            total + value * [0.2126, 0.7152, 0.0722][index],
          0,
        );
    const ratio = (a: string, b: string) => {
      const x = luminance(rgb(a));
      const y = luminance(rgb(b));
      return (
        Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) /
        100
      );
    };
    const ground = getComputedStyle(
      document.querySelector(".pf-dashboard") as Element,
    ).backgroundColor;
    const colour = (selector: string) => {
      const el = document.querySelector(
        `[data-testid='home-base'] ${selector}`,
      );
      return el ? getComputedStyle(el).color : ground;
    };
    const parts = {
      name: colour(".luca-place-row-summary"),
      ask: colour(".luca-place-row-title"),
      place: colour(".pf-home-base-lead"),
      title: colour(".pf-home-base-rest"),
      time: colour(".pf-home-base-time"),
      label: colour(".pf-home-base-label"),
      mac: colour(".pf-home-base-mac"),
      sentence: colour(".pf-home-base-read"),
    };
    return {
      ground,
      ...Object.fromEntries(
        Object.entries(parts).map(([key, value]) => [
          key,
          ratio(value, ground),
        ]),
      ),
    };
  });
}

async function still(page: Page, file: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ animations: "disabled", caret: "hide", path: file });
  return { file: path.basename(file), hash: sha(file) };
}

test("the real page: every kind waiting, where you left off, work in motion", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser);
  await settle(page);
  await expect(page.locator(".pf-home-base-section")).toHaveCount(3);
  await expect(page.locator("[data-place='session']").first()).toBeVisible();
  const shown = await read(page);
  measure("real-full", shown);

  expect(shown.day).toBe("Saturday, November 28");
  expect(shown.headline).toBe("What are you working on?");
  expect(shown.standfirst).toBe(
    "Good evening, Riley. Six things are waiting on you. Two tasks are in motion.",
  );
  expect(shown.sentence).toBe(
    "Six things are waiting on you. Two tasks are in motion.",
  );
  const [waiting, leftOff, motion] = shown.sections;
  expect(shown.sections.map((section) => section.label)).toEqual([
    "Waiting on you",
    "Where you left off",
    "In motion",
  ]);

  // Every kind, its asker's own mark and name, its own answers; a sixth
  // beyond the five.
  expect(waiting.rows.map((row) => row.kind)).toEqual([
    "permission",
    "question",
    "exchange",
    "proposal",
    "project",
  ]);
  for (const row of waiting.rows)
    expect(row.answers).toEqual(ANSWERS[row.kind as keyof typeof ANSWERS]);
  expect(waiting.more).toEqual(["1 more in Needs you"]);
  expect(waiting.rows.map((row) => [row.face, row.key])).toEqual([
    ["agent", ATLAS],
    ["agent", WREN],
    ["agent", LUCA],
    ["agent", LUCA],
    ["agent", LUCA],
  ]);
  expect(waiting.rows[0]?.text).toBe(
    "Run the release scriptAtlas · Outside your projects",
  );
  // The ask on one line, cut; the whole of it in the row's spoken name.
  const ask = page
    .getByTestId("home-base-ask-question:question-word")
    .locator(".luca-place-row-title");
  const line = await ask.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      lines: Math.round(
        el.getBoundingClientRect().height / Number.parseFloat(style.lineHeight),
      ),
      overflow: style.textOverflow,
      wrap: style.whiteSpace,
    };
  });
  expect(line).toEqual({ lines: 1, overflow: "ellipsis", wrap: "nowrap" });
  expect(waiting.rows[1]?.name).toBe(
    "Should the Tidepool page say preview or beta?, Wren. Open the conversation",
  );

  // Three places, newest first: a session by its folder alone (the
  // Brain-connected list's title from the same second is not known to be
  // its own), Luca's conversation in Luca's own mark, another session.
  expect(
    leftOff.rows.map((row) => [row.face, row.key ?? null, row.text]),
  ).toEqual([
    ["app", null, "luca-agent-network-v1Pick up2m ago"],
    ["agent", LUCA, "LucaPick up3m ago"],
    ["app", null, "mnemos-engine-pagePick up4m ago"],
  ]);
  expect(shown.all).not.toContain("The memory link fix");
  expect(leftOff.more).toEqual(["Earlier"]);
  await page
    .getByRole("button", { name: "Earlier places you left off" })
    .click();
  await expect(
    page.locator("[data-place]").nth(3).getByRole("button"),
  ).toBeFocused();
  const unfolded = await read(page);
  const places = unfolded.sections[1].rows.map((row) => row.name);
  measure("real-left-off-unfolded", places);
  expect(places.length).toBeGreaterThan(3);
  expect(places.length).toBeLessThanOrEqual(10);
  expect(places[3]).toBe("Pick up general, 5m ago");
  // Two sessions in one folder: one row, the newer; every session is named
  // by its folder alone.
  expect(
    places.filter((name) => name.includes("luca-agent-network-v1")),
  ).toEqual(["Pick up luca-agent-network-v1, in Claude Code, 2m ago"]);
  expect(places).toContain(
    "Pick up polyphonic-landing, in Claude Code, 3h ago",
  );

  // In motion: Stop where the task card offers it; the handed-off task says
  // where it is and offers none.
  expect(motion.rows.map((row) => [row.text, row.stop])).toEqual([
    ["Mapping the app12m", "Stop"],
    ["Follow up in the engine pagePicked up30m", ""],
  ]);
  expect(motion.more).toEqual([]);
  expect(shown.mac).toEqual(["On this Mac: Claude Code, Codex, Hermes"]);
  // The bar keeps today's hint: the page promises nothing it cannot do.
  await expect(
    page.getByTestId("message-input").locator("[data-placeholder]"),
  ).toHaveAttribute("data-placeholder", "Ask Luca to handle something…");
  const ids = idsShown(unfolded);
  measure("real-ids-shown", { ids });
  expect(ids).toBe(0);
  measure("real-console", errors);
  expect(errors).toEqual([]);
  await context.close();
});

test("a session wears no title it is not known to have: never another's, never an id", async ({
  browser,
}) => {
  // The checker's case: alpha changed at :00.7 and its title was read at
  // :01; beta changed at :01.2. Then a title that is a uuid and one that is
  // a long run of hex, each in the second its own session's file changed.
  const base = Math.floor((T - 10 * 60_000) / 1000) * 1000;
  const iso = (ms: number) => new Date(base + ms).toISOString();
  const fixture = harness();
  fixture.lists.claude_code.sessions = (
    [
      ["alpha", 700],
      ["beta", 1200],
      ["gamma", -60_000],
      ["delta", -120_000],
    ] as const
  ).map(([name, ms]) => ({
    ...SESSION,
    selectionKey: `stable-home-${name}`,
    sessionId: `home-${name}`,
    title: "Claude Code session 5b6c7d8e",
    updatedAt: iso(ms).replace(/\.(\d{3})Z$/, ".$1456789+00:00"),
    workingFolder: `/synthetic/work/${name}`,
    workspace: name,
  }));
  fixture.lists.codex.sessions = [];
  const second = (ms: number) => iso(ms).replace(/\.\d{3}Z$/, "Z");
  const titles = {
    ...TITLES,
    sessions: [
      connected("session-of-alpha", "Alpha's own title", second(1000)),
      connected(
        "session-of-gamma",
        "019a3f2e-77aa-7c11-9d2e-3b1f0c2a9e41",
        second(-60_000),
      ),
      connected(
        "session-of-delta",
        "4f1e9a2c0b7d3e119c2a6f404f1e9a2c",
        second(-120_000),
      ),
    ],
    totalSessionCount: 3,
  };
  const { context, errors, page } = await boot(browser, { fixture });
  await settle(page, { titles });
  await page
    .getByRole("button", { name: "Earlier places you left off" })
    .click();
  const shown = await read(page);
  const sessions = shown.sections[1].rows.filter((row) =>
    ["alpha", "beta", "gamma", "delta"].includes(row.lead),
  );
  measure("real-title-rule", { sessions, titles: titles.sessions });
  // Each session by its folder alone: no title is known to belong to it.
  expect(sessions.map((row) => [row.lead, row.rest])).toEqual([
    ["beta", null],
    ["alpha", null],
    ["gamma", null],
    ["delta", null],
  ]);
  for (const words of [shown.all, ...shown.spoken]) {
    expect(words).not.toContain("Alpha's own title");
    expect(words).not.toMatch(UUID);
  }
  for (const row of shown.sections[1].rows)
    expect([row.text, row.name].join(" ")).not.toMatch(/[0-9a-f]{16,}/i);
  expect(errors).toEqual([]);
  await context.close();
});

test("each kind answered on Home leaves, Stop is the task card's, the sentence follows", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser);
  await settle(page);
  const sentence = page.locator(".pf-home-base-sentence");
  await expect(sentence).toHaveText(
    "Six things are waiting on you. Two tasks are in motion.",
  );
  const seen = [await sentence.textContent()];
  const row = (key: string) => page.getByTestId(`home-base-ask-${key}`);
  const answer = async (key: string, words: string[], call: string) => {
    for (const word of words)
      await row(key).getByRole("button", { name: word, exact: true }).click();
    await expect(row(key)).toHaveCount(0);
    return commands(page, call);
  };
  const answered = {
    permission: await answer(
      "permission:permission-release",
      ["Allow once"],
      "resolve_managed_permission",
    ),
    question: await answer(
      "question:question-word",
      ["Beta", "Send"],
      "resolve_managed_input",
    ),
    exchange: await answer(
      `exchange:${"2".repeat(64)}`,
      ["Stop here"],
      "resolve_exchange",
    ),
    proposal: await answer(
      "proposal:proposal-notes",
      ["Not now"],
      "respond_runtime_task_proposal",
    ),
    project: await answer(
      "project:project-ghost",
      ["Not now"],
      "finish_project_proposal",
    ),
  };
  for (const calls of Object.values(answered)) expect(calls).toHaveLength(1);
  // The sixth, beyond the five, has come up into its place.
  await expect(row("proposal:proposal-images")).toBeVisible();
  await expect(sentence).toHaveText(
    "One thing is waiting on you. Two tasks are in motion.",
  );
  seen.push(await sentence.textContent());
  await expect(page.getByText("1 more in Needs you")).toHaveCount(0);

  // Stop: the card's call, for this task only, with no confirmation (the
  // card has none).
  await page
    .getByRole("button", { name: "Stop Mapping the app in Claude Code" })
    .click();
  await expect(sentence).toHaveText(
    "One thing is waiting on you. One task is in motion.",
  );
  seen.push(await sentence.textContent());
  const stops = await commands(page, "cancel_runtime_task");
  expect(stops).toEqual([{ taskId: "home-task-mapping" }]);
  await expect(page.getByText("Mapping the app")).toHaveCount(0);

  await answer(
    "proposal:proposal-images",
    ["Not now"],
    "respond_runtime_task_proposal",
  );
  await expect(sentence).toHaveText(
    "Nothing is waiting on you. One task is in motion.",
  );
  seen.push(await sentence.textContent());
  await expect(
    page.getByRole("heading", { name: "Waiting on you" }),
  ).toHaveCount(0);
  measure("real-answered", {
    answered,
    sentences: seen,
    stopCall: stops,
    errors,
  });
  expect(errors).toEqual([]);
  await context.close();
});

test("a session row and a conversation row open where they were left", async ({
  browser,
}) => {
  const { context, page } = await boot(browser);
  const luca = await settle(page);
  await page
    .getByRole("button", { name: /^Pick up luca-agent-network-v1, / })
    .click();
  await expect(page.getByTestId("harness-workspace")).toBeVisible();
  const session = {
    address: await page.evaluate(() => decodeURIComponent(location.hash)),
    // The selected row is this session's: an untitled session is named by
    // its folder, so its title is the folder and no project line repeats it.
    selected: await page
      .locator(".hws-session-row[aria-current='true'] .hws-session-title")
      .textContent(),
    selectedRows: await page
      .locator(".hws-session-row[aria-current='true']")
      .count(),
  };
  expect(session.selectedRows).toBe(1);
  // Two sessions share that folder: the selected one is the newer, this
  // session (the list is newest first), not the older one.
  const sameFolder = await page
    .locator(".hws-session-row")
    .filter({ hasText: "luca-agent-network-v1" })
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("aria-current") === "true"),
    );
  expect(sameFolder).toEqual([true, false]);
  expect(session.address).toBe(
    "#/apps/claude?session=stable-home-claude-memory",
  );
  expect(session.selected).toBe("luca-agent-network-v1");

  await page.goto("/#/dashboard");
  await page.getByRole("button", { name: /^Pick up Luca, / }).click();
  await expect
    .poll(() => page.evaluate(() => location.hash))
    .toBe(`#/channels/${luca}`);
  // The conversation itself: Luca's last words in it are on the page.
  await expect(
    page.getByText(
      "The landing page builds again. The notes are in the folder.",
    ),
  ).toBeVisible();
  const conversation = {
    address: await page.evaluate(() => location.hash),
    lastWords: "The landing page builds again. The notes are in the folder.",
  };
  measure("real-opens", { conversation, luca, session });
  await context.close();
});

test("the calm page: the day, the question, the standfirst and the faint line", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: null,
    waiting: {},
  });
  await settle(page, { calm: true });
  const shown = await read(page);
  measure("real-calm", shown);
  expect(shown.day).toBe("Saturday, November 28");
  expect(shown.headline).toBe("What are you working on?");
  expect(shown.standfirst).toBe(
    "Good evening, Riley. Nothing is waiting on you.",
  );
  expect(shown.sections).toEqual([]);
  expect(shown.mac).toEqual(["On this Mac: Claude Code, Codex, Hermes"]);
  expect(shown.all).not.toMatch(/\b0\b/);
  measure(
    "real-calm-still",
    await still(page, path.join(SHOTS, "real-calm-dark-1280.png")),
  );
  expect(errors).toEqual([]);
  await context.close();
});

test("figures above ten, and each more line opens its place", async ({
  browser,
}) => {
  const fixture = harness();
  const [working] = fixture.tasks;
  fixture.tasks = Array.from({ length: 11 }, (_, index) => ({
    ...working,
    startedAt: ago(index + 2),
    summary: `Check chapter ${index + 1} of the guide`,
    taskId: `home-task-guide-${index + 1}`,
  }));
  const { context, errors, page } = await boot(browser, {
    fixture,
    waiting: {
      managedPermissions: Array.from({ length: 12 }, (_, index) =>
        permission(
          `permission-step-${index + 1}`,
          `Run step ${index + 1} of the release`,
        ),
      ),
    },
  });
  await settle(page);
  const shown = await read(page);
  measure("real-figures", shown);
  expect(shown.sentence).toBe(
    "12 things are waiting on you. 11 tasks are in motion.",
  );
  expect(shown.sections[0]?.rows).toHaveLength(5);
  expect(shown.sections[0]?.more).toEqual(["7 more in Needs you"]);
  expect(shown.sections[2]?.rows).toHaveLength(5);
  expect(shown.sections[2]?.more).toEqual(["6 more in All work"]);
  await page.getByRole("button", { name: "6 more in All work" }).click();
  await expect(
    page.getByRole("button", { name: "All work", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await page.getByRole("button", { name: "7 more in Needs you" }).click();
  await expect
    .poll(() => page.evaluate(() => location.hash))
    .toContain("/needs-you");
  await expect(page.getByTestId("needs-you-card")).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});

test("a list that could not be read says so in its place, and reads again", async ({
  browser,
}) => {
  const fixture = harness();
  const codex = fixture.lists.codex;
  // A harness the fixture does not know is a failed read of that list.
  delete (fixture.lists as Partial<typeof fixture.lists>).codex;
  const { context, page } = await boot(browser, { fixture });
  await settle(page);
  const line = page.locator(".pf-home-base-failed");
  await expect(line).toHaveText(
    "Codex sessions could not be loaded. Try again",
  );
  const before = await read(page);
  await page.evaluate((list) => {
    const runtime = window as Window & {
      __BUZZ_E2E_HARNESS_DASHBOARD__?: HarnessDashboardFixture;
    };
    if (runtime.__BUZZ_E2E_HARNESS_DASHBOARD__)
      runtime.__BUZZ_E2E_HARNESS_DASHBOARD__.lists.codex = list;
  }, codex);
  await line.getByRole("button", { name: "Try again" }).click();
  await expect(line).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Pick up mnemos-engine-page, / }),
  ).toBeVisible();
  measure("real-failed", {
    before: before.sections[1],
    after: (await read(page)).sections[1],
  });
  measure(
    "real-failed-still",
    await still(page, path.join(PROOF, "real-failed-recovered.png")),
  );
  await context.close();
});

test("arriving: the day, Now and the greeting at once, the rest together, nothing above moves", async ({
  browser,
}) => {
  // One first answer held back past the second (the tool check, which only
  // the last line reads): the rest arrive on the second, together, and the
  // late answer moves nothing above it. It is held to 5 s, so the rest under
  // 1.6 s after the page can only be Home's own second (WP-68 round 5).
  const { context, page } = await boot(browser, {
    hold: { list_runtime_connection_status: 5000 },
    second: true,
  });
  await expect(page.locator(".pf-home-base-sentence")).toBeVisible();
  const boxes = () =>
    page.evaluate(() =>
      [
        ".pf-home-base-day",
        ".pf-home-base-now-label",
        ".pf-home-base-now",
        ".pf-home-base-read",
        ".pf-home-base-section",
      ].map((selector) => {
        const box = document.querySelector(selector)?.getBoundingClientRect();
        return box
          ? [Math.round(box.y * 10) / 10, Math.round(box.height)]
          : null;
      }),
    );
  const early = await boxes();
  await settle(page);
  await expect(
    page.locator("[data-place='conversation']").first(),
  ).toBeVisible();
  // The late answer has come, and its line is drawn.
  await expect(page.locator(".pf-home-base-mac").first()).toBeVisible();
  const late = await boxes();
  const { seconds, seen } = await page.evaluate(() => {
    const w = window as Window & {
      __HOME_SECOND__?: number[];
      __HOME_SEEN__?: Record<string, number>;
    };
    return { seconds: w.__HOME_SECOND__ ?? [], seen: w.__HOME_SEEN__ };
  });
  // Home's own second: the last it set before the sentence came.
  const second = seconds.filter((at) => at <= (seen?.sentence ?? 0)).at(-1);
  const arrival = {
    headlineAfterPage: Math.round((seen?.headline ?? -1) - (seen?.page ?? 0)),
    sentenceAfterPage: Math.round((seen?.sentence ?? 0) - (seen?.page ?? 0)),
    sectionAfterPage: Math.round((seen?.section ?? 0) - (seen?.page ?? 0)),
    sentenceAfterSecond:
      second === undefined ? null : Math.round((seen?.sentence ?? 0) - second),
  };
  measure("real-arrival", { arrival, early, late, seconds, seen });
  // Now, the headline, is drawn with the page, before anything arrives.
  expect(arrival.headlineAfterPage).toBe(0);
  // The rest not before Home's own second, counted from the moment Home set
  // it, on the clock it runs on, which no load can move against it (WP-68
  // round 4). Counted from when the test first saw the page, as it was, load
  // could shorten it: 863 ms once.
  expect(second, "Home set its own second").toBeDefined();
  expect(arrival.sentenceAfterSecond).toBeGreaterThanOrEqual(1000);
  expect(arrival.sentenceAfterPage).toBeLessThan(1600);
  expect(arrival.sectionAfterPage).toBe(arrival.sentenceAfterPage);
  expect(late).toEqual(early);
  await context.close();
});

test("the whole column at once, dark and light, and its keyboard path", async ({
  browser,
}) => {
  const stills = [];
  for (const mode of ["dark", "light"] as const) {
    const { context, errors, page } = await boot(browser, {
      height: 1240,
      mode,
    });
    await settle(page);
    await expect(page.locator("[data-place='session']").first()).toBeVisible();
    stills.push(
      await still(page, path.join(SHOTS, `real-full-${mode}-tall.png`)),
    );
    const column = await page.evaluate(() => {
      const base = document.querySelector("[data-testid='home-base']");
      const dock = document.querySelector(".pf-home-dock");
      return {
        bottom: Math.round(base?.getBoundingClientRect().bottom ?? 0),
        barTop: Math.round(dock?.getBoundingClientRect().top ?? 0),
      };
    });
    measure(`real-inks-${mode}`, { column, inks: await inks(page) });
    if (mode === "dark") {
      // Every stop in the column, in order, by what it says.
      await page.locator(".pf-home-base-day").click();
      const order: string[] = [];
      for (let step = 0; step < 40; step += 1) {
        await page.keyboard.press("Tab");
        const stop = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el?.closest("[data-testid='home-base']")) return null;
          return (
            el.getAttribute("aria-label") ??
            el.textContent?.replace(/\s+/g, " ").trim() ??
            ""
          );
        });
        if (stop === null) break;
        order.push(stop);
      }
      measure("real-focus-order", order);
      // A row's mark, words and answers share one middle line.
      const middles = await page.evaluate(() => {
        const middle = (el: Element | null | undefined) => {
          const box = el?.getBoundingClientRect();
          return box ? box.top + box.height / 2 : Number.NaN;
        };
        const offset = (row: Element | null, words: string, other: string) =>
          Math.round(
            (middle(row?.querySelector(other)) -
              middle(row?.querySelector(words))) *
              10,
          ) / 10;
        const ask = document.querySelector(".pf-home-base-asks > *");
        const place = document.querySelector("[data-place]");
        return {
          askFace: offset(ask, ".luca-place-row-summary", "[data-face]"),
          askAnswer: offset(
            ask,
            ".luca-place-row-summary",
            ".luca-ask-answers button",
          ),
          placeFace: offset(place, ".pf-home-base-lead", "[data-face]"),
        };
      });
      measure("real-row-middles", middles);
      for (const value of Object.values(middles))
        expect(Math.abs(value)).toBeLessThanOrEqual(1);
      // The ring a focused row wears, reached by the keyboard, close up.
      const place = page.locator("[data-place]").first().getByRole("button");
      await place.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(place).toBeFocused();
      const ring = await place.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          focusVisible: el.matches(":focus-visible"),
          outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineOffset}`,
        };
      });
      measure("real-focus-ring", ring);
      expect(ring.focusVisible).toBe(true);
      expect(ring.outline).toBe("solid 2px 3px");
      const row = await place.boundingBox();
      if (row)
        await page.screenshot({
          animations: "disabled",
          caret: "hide",
          clip: {
            x: row.x - 12,
            y: row.y - 10,
            width: row.width + 24,
            height: row.height + 20,
          },
          path: path.join(PROOF, "real-focus-place-row.png"),
          scale: "device",
        });
      const box = await page.locator(".pf-home-base").boundingBox();
      if (box)
        await page.screenshot({
          animations: "disabled",
          caret: "hide",
          clip: { x: box.x - 8, y: box.y, width: 620, height: 520 },
          path: path.join(PROOF, "real-top-crop.png"),
          scale: "device",
        });
    }
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("real-stills", stills);
});

/** Eighty characters of each kind of words a row can hold. */
const LONG = {
  name: "Atlas, who keeps the release notes, the changelog and each store listing in step",
  other:
    "Wren, who writes each word the Tidepool app says to the people who first open it",
  ask: "Run the release script for the Tidepool landing page and all its store listings.",
  question:
    "Should the landing page for the Tidepool app say preview, beta, or early access?",
  folder:
    "delta-project-with-a-very-long-folder-name-that-goes-on-and-on-past-eighty-chars",
  task: "Rewrite every chapter of the guide so each one reads well aloud and on the phone",
};

type Box = { x: number; y: number; right: number; bottom: number };

/** Every row's parts as the boxes they are drawn in (each cut to whatever
 *  clips it), each read with its row in view, and what would scroll
 *  sideways. */
async function layout(page: Page) {
  return page.evaluate(() => {
    const base = document.querySelector<HTMLElement>(
      "[data-testid='home-base']",
    );
    if (!base) throw new Error("Home is not drawn.");
    const box = (el: Element | null | undefined) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      let drawn = { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
      for (
        let up = el.parentElement;
        up && up !== base;
        up = up.parentElement
      ) {
        if (getComputedStyle(up).overflowX === "visible") continue;
        const clip = up.getBoundingClientRect();
        drawn = {
          x: Math.max(drawn.x, clip.x),
          y: Math.max(drawn.y, clip.y),
          right: Math.min(drawn.right, clip.right),
          bottom: Math.min(drawn.bottom, clip.bottom),
        };
      }
      return drawn;
    };
    // One character's width in the element's own type: the "0" (`ch`).
    const ch = (el: Element) => {
      const pen = document.createElement("canvas").getContext("2d");
      if (!pen) return 0;
      pen.font = getComputedStyle(el).font;
      return pen.measureText("0").width;
    };
    // Something else is drawn at its middle.
    const covered = (el: Element | null) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(
        r.x + r.width / 2,
        r.y + r.height / 2,
      );
      return !(hit && (hit === el || el.contains(hit)));
    };
    // Before anything is scrolled into view: what scrolls sideways.
    const doc = document.scrollingElement as HTMLElement;
    const sideways = [{ who: "page", el: doc }];
    for (let el = base.parentElement; el; el = el.parentElement)
      if (/auto|scroll/.test(getComputedStyle(el).overflowX))
        sideways.push({ who: el.className.toString(), el });
    const scroll = sideways.map(({ who, el }) => ({
      who,
      scroll: el.scrollWidth,
      client: el.clientWidth,
    }));
    const asks = [...base.querySelectorAll(".pf-home-base-asks > li")].map(
      (li) => {
        li.scrollIntoView({ block: "center", inline: "nearest" });
        const name = li.querySelector(".luca-place-row-summary");
        const answers = [...li.querySelectorAll(".luca-ask-answers button")];
        return {
          key: (li as HTMLElement).dataset.askKey ?? "",
          ch: name ? ch(name) : 0,
          name: box(name),
          ask: box(li.querySelector(".luca-place-row-title")),
          answers: answers.map(box),
          clipped: answers.filter((b) => b.scrollWidth > b.clientWidth + 1)
            .length,
          covered: answers.filter(covered).length,
          words: name?.textContent ?? "",
          hover: name?.getAttribute("title") ?? null,
          spoken:
            li
              .querySelector(".luca-place-row-open")
              ?.getAttribute("aria-label") ?? "",
        };
      },
    );
    const rows = [...base.querySelectorAll(".pf-home-base-row")].map((li) => {
      li.scrollIntoView({ block: "center", inline: "nearest" });
      const time = li.querySelector(".pf-home-base-time");
      const stop = li.querySelector(".pf-home-base-actions button");
      return {
        words: li.querySelector(".pf-home-base-lead")?.textContent ?? "",
        row: box(li),
        open: box(li.querySelector(".pf-home-base-open")),
        lead: box(li.querySelector(".pf-home-base-lead")),
        rest: box(li.querySelector(".pf-home-base-rest")),
        time: box(time),
        stop: box(stop),
        covered: [time, stop].filter(covered).length,
      };
    });
    const column = base.getBoundingClientRect();
    return { asks, rows, scroll, column: { right: column.right } };
  });
}

/** Two drawn boxes share more than half a pixel each way. A box cut away
 *  to nothing is not drawn. */
const overlaps = (a: Box | null, b: Box | null) =>
  Boolean(
    a &&
      b &&
      a.right - a.x > 0.5 &&
      b.right - b.x > 0.5 &&
      a.x < b.right - 0.5 &&
      b.x < a.right - 0.5 &&
      a.y < b.bottom - 0.5 &&
      b.y < a.bottom - 0.5,
  );

test("long words never hide an ask or cover an answer, and the page never scrolls sideways", async ({
  browser,
}) => {
  for (const [name, words] of Object.entries(LONG))
    expect(words, name).toHaveLength(80);
  const agents = AGENTS.map((agent) =>
    agent.pubkey === ATLAS
      ? { ...agent, name: LONG.name }
      : agent.pubkey === WREN
        ? { ...agent, name: LONG.other }
        : agent,
  );
  const waiting = {
    ...WAITING,
    managedInputs: WAITING.managedInputs.map((input) => ({
      ...input,
      request: { ...input.request, message: LONG.question },
    })),
    managedPermissions: [permission("permission-release", LONG.ask)],
  };
  const seeded = () => {
    const fixture = harness();
    const [newest] = fixture.lists.claude_code.sessions;
    fixture.lists.claude_code.sessions = [
      {
        ...newest,
        selectionKey: "stable-home-claude-long",
        sessionId: "home-claude-long",
        updatedAt: nanos(1),
        workingFolder: `/synthetic/work/${LONG.folder}`,
        workspace: LONG.folder,
      },
      ...fixture.lists.claude_code.sessions,
    ];
    const [first, ...rest] = fixture.tasks;
    fixture.tasks = [{ ...first, summary: LONG.task }, ...rest];
    return fixture;
  };
  const sizes = [
    [1280, 800],
    [900, 700],
    [800, 500],
  ] as const;
  const seen: Record<string, unknown> = {};
  for (const mode of ["dark", "light"] as const)
    for (const [width, height] of sizes) {
      const { context, errors, page } = await boot(browser, {
        agents,
        fixture: seeded(),
        height,
        mode,
        waiting,
        width,
      });
      await settle(page);
      await expect(
        page.getByTestId("home-base").getByText(LONG.task),
      ).toBeVisible();
      const take = `${mode}-${width}x${height}`;
      if (mode === "light" && width === 900)
        seen.still = await still(
          page,
          path.join(SHOTS, "fix-long-name-900-light.png"),
        );
      const shape = await layout(page);
      seen[take] = shape;
      measure("fix-long-text", seen);
      // Nothing scrolls sideways.
      for (const each of shape.scroll)
        expect
          .soft(each.scroll, `${take} ${each.who}`)
          .toBeLessThanOrEqual(each.client);
      expect(shape.asks).toHaveLength(5);
      for (const ask of shape.asks) {
        const where = `${take} ${ask.key}`;
        // Name, ask and answers: no two drawn over each other.
        const parts = [ask.name, ask.ask, ...ask.answers];
        for (const [i, a] of parts.entries())
          for (const b of parts.slice(i + 1))
            expect.soft(overlaps(a, b), `${where} overlap`).toBe(false);
        // The answers whole and unshrunk, nothing on them.
        expect.soft(ask.clipped, `${where} clipped`).toBe(0);
        expect.soft(ask.covered, `${where} covered`).toBe(0);
        // The name cut at twenty characters at most; the ask keeps sixteen.
        const nameWidth = (ask.name?.right ?? 0) - (ask.name?.x ?? 0);
        const askWidth = (ask.ask?.right ?? 0) - (ask.ask?.x ?? 0);
        expect
          .soft(nameWidth, `${where} name`)
          .toBeLessThanOrEqual(ask.ch * 20 + 1);
        expect
          .soft(askWidth, `${where} ask`)
          .toBeGreaterThanOrEqual(ask.ch * 16 - 1);
        // Answers on a second line start at the words' left edge.
        const first = ask.answers[0];
        if (first && ask.name && first.y >= ask.name.bottom)
          expect
            .soft(Math.abs(first.x - ask.name.x), `${where} edge`)
            .toBeLessThanOrEqual(1);
        // The whole name stays in the spoken name and the hover title.
        expect.soft(ask.spoken, `${where} spoken`).toContain(ask.words);
        expect.soft(ask.hover, `${where} hover`).toBe(ask.words);
      }
      for (const row of shape.rows) {
        const where = `${take} ${row.words.slice(0, 24)}`;
        const parts = [row.lead, row.rest, row.time, row.stop];
        for (const [i, a] of parts.entries())
          for (const b of parts.slice(i + 1))
            expect.soft(overlaps(a, b), `${where} overlap`).toBe(false);
        // The time and Stop at their places, whole, nothing on them.
        expect.soft(row.covered, `${where} covered`).toBe(0);
        if (row.time && row.open)
          expect
            .soft(row.time.right, `${where} time`)
            .toBeLessThanOrEqual(row.open.right);
        if (row.row && shape.column)
          expect
            .soft(row.row.right, `${where} edge`)
            .toBeLessThanOrEqual(shape.column.right + 8.5);
      }
      expect(errors).toEqual([]);
      await context.close();
    }
});

/** Others in Polyphonic, known from their profiles (WP-66 round 2, decision
 *  4): two people, an agent that is not on this Mac, and a person with no
 *  name, whom the mock names by the start of their key. */
const SAM = "5a".repeat(32);
const ORION = "0e".repeat(32);
const JUNO = "4b".repeat(32);
const NAMELESS = "7f3a9c21e4b05d68".repeat(4);
const PEOPLE = [
  { displayName: "Sam Rivera", pubkey: SAM },
  { displayName: "Orion", isAgent: true, pubkey: ORION },
  { displayName: "Juno Park", pubkey: JUNO },
  { displayName: null, pubkey: NAMELESS },
];

/** A person, the agent known only from its profile, the person with no name
 *  and a group with no name of its own, each last spoken in a minute apart
 *  from a minute before the clock; and a room nothing is said in. */
async function converse(page: Page) {
  const ids = await page.evaluate(
    async ({ at, juno, nameless, orion, sam }) => {
      const runtime = window as typeof window & {
        __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: Mock;
        __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
          channelId: string;
          content: string;
          createdAt: number;
          pubkey: string;
        }) => unknown;
        __BUZZ_E2E_QUERY_CLIENT__?: {
          invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
        };
      };
      const mock = runtime.__BUZZ_E2E_INVOKE_MOCK_COMMAND__;
      const emit = runtime.__BUZZ_E2E_EMIT_MOCK_MESSAGE__;
      const client = runtime.__BUZZ_E2E_QUERY_CLIENT__;
      if (!mock || !emit || !client)
        throw new Error("The mock bridge is unavailable.");
      const made = async (command: string, input: unknown) =>
        ((await mock(command, input)) as { id: string }).id;
      const ids = {
        person: await made("open_dm", { pubkeys: [sam] }),
        agent: await made("open_dm", { pubkeys: [orion] }),
        nameless: await made("open_dm", { pubkeys: [nameless] }),
        group: await made("open_dm", { pubkeys: [sam, juno] }),
        room: await made("create_channel", {
          channelType: "stream",
          name: "Quiet room",
          visibility: "open",
        }),
      };
      const said = [
        [ids.person, sam],
        [ids.agent, orion],
        [ids.nameless, nameless],
        [ids.group, juno],
      ];
      for (const [index, [channelId, pubkey]] of said.entries())
        emit({
          channelId,
          content: "Here when you are.",
          createdAt: at - 60 * (index + 1),
          pubkey,
        });
      await client.invalidateQueries({ queryKey: ["channels"] });
      return ids;
    },
    {
      at: Math.floor(T / 1000),
      juno: JUNO,
      nameless: NAMELESS,
      orion: ORION,
      sam: SAM,
    },
  );
  await page.waitForTimeout(800);
  return ids;
}

/** Shows an agent in Chats, as its own Show in Chats switch keeps the choice
 *  (agentRailVisibility.ts): on this Mac, under this owner and community. */
async function showInChats(page: Page, pubkey: string) {
  await page.evaluate(async (pubkey) => {
    const mock = (
      window as typeof window & { __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: Mock }
    ).__BUZZ_E2E_INVOKE_MOCK_COMMAND__;
    const owner = (
      (await mock?.("get_identity")) as { pubkey?: string } | undefined
    )?.pubkey;
    const communities = JSON.parse(
      localStorage.getItem("buzz-communities") ?? "[]",
    ) as { id: string; relayUrl: string }[];
    const active =
      communities.find(
        (each) => each.id === localStorage.getItem("buzz-active-community-id"),
      ) ?? communities[0];
    if (!owner || !active) throw new Error("No owner or community to keep it.");
    const key = `polyphonic.agent-rail-visibility.v1:${encodeURIComponent(active.relayUrl)}:${encodeURIComponent(active.id)}:${owner.toLowerCase()}`;
    const choices = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...choices, [pubkey]: true }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, pubkey);
}

type Mark = { face: string | null; icon: string | null; key: string | null };

/** Each conversation's own row in the Chats rail, if it has one: the name
 *  and the mark the rail draws. */
async function railRows(page: Page, ids: Record<string, string>) {
  return page.evaluate(
    ({ ids, luca }) => {
      const rail = document.querySelector("[data-shell-rail]");
      if (!rail) throw new Error("The rail is not drawn.");
      return Object.fromEntries(
        Object.entries(ids).map(([what, id]) => {
          const row = rail.querySelector<HTMLElement>(
            `.luca-rail-row[data-channel-id="${id}"]`,
          );
          if (!row) return [what, null];
          const face = row.querySelector<HTMLElement>(".luca-rail-face");
          return [
            what,
            {
              name:
                row.querySelector(".luca-rail-row-name")?.textContent?.trim() ??
                "",
              mark: {
                face: face?.dataset.face ?? null,
                icon:
                  /lucide-([a-z-]+)/.exec(
                    face?.querySelector("svg")?.getAttribute("class") ?? "",
                  )?.[1] ?? null,
                key:
                  row.dataset.homeKind === "luca"
                    ? luca
                    : (row.dataset.agentPubkey ?? null),
              },
            },
          ];
        }),
      ) as Record<string, { name: string; mark: Mark } | null>;
    },
    { ids, luca: LUCA },
  );
}

test("a conversation wears the rail's name and mark: people, a profile's agent, a group, a quiet room", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, { profiles: PEOPLE });
  const luca = await settle(page);
  if (!luca) throw new Error("Luca's conversation was not made.");
  const ids = { luca, ...(await converse(page)) };

  // The rail, in Chats: as it is, then with Orion shown by its own choice.
  await page.goto("/#/");
  await expect(page.locator("[data-shell-rail]")).toBeVisible();
  await expect(page.getByTestId(`rail-home-room:${ids.group}`)).toBeVisible();
  await expect(page.getByTestId(`rail-home-room:${ids.room}`)).toBeVisible();
  const rail = await railRows(page, ids);
  await showInChats(page, ORION);
  await expect(page.getByTestId(`rail-home-agent:${ORION}`)).toBeVisible();
  const chosen = await railRows(page, ids);

  // Home: every place, Earlier unfolded.
  await page.goto("/#/dashboard");
  await expect(page.locator("[data-place]").nth(2)).toBeVisible();
  await page
    .getByRole("button", { name: "Earlier places you left off" })
    .click();
  await expect(page.locator("[data-place]").nth(6)).toBeVisible();
  await waitForAnimations(page);
  const shown = await read(page);
  const places = shown.sections[1]?.rows ?? [];
  const home = Object.fromEntries(
    Object.keys(ids).map((what) => {
      const name =
        what === "person"
          ? "Sam Rivera"
          : what === "nameless"
            ? "Person"
            : what === "agent"
              ? (chosen.agent?.name ?? "Orion")
              : (rail[what]?.name ?? "");
      const row = places.find((each) => each.lead === name);
      return [
        what,
        row
          ? {
              name: row.lead,
              mark: {
                face: row.face ?? null,
                icon: row.icon,
                key: row.key ?? null,
              },
            }
          : null,
      ];
    }),
  );
  const picture = await still(
    page,
    path.join(SHOTS, "fix-left-off-names-dark.png"),
  );
  const seen = { chosen, home, ids, picture, places, rail };
  measure("fix-left-off-names", seen);

  // What the rail draws, Home wears exactly: Luca, the group by its
  // members, and Orion once Chats shows it.
  for (const what of ["luca", "group"] as const) {
    expect.soft(rail[what], `${what} in the rail`).not.toBeNull();
    expect.soft(home[what], what).toEqual(rail[what]);
  }
  expect.soft(rail.group?.name).toBe("Juno Park + Sam Rivera");
  expect.soft(rail.agent, "Orion before it is shown").toBeNull();
  expect.soft(chosen.agent).toEqual({
    name: "Orion",
    mark: { face: "agent", icon: null, key: ORION },
  });
  expect.soft(home.agent, "Orion").toEqual(chosen.agent);

  // The rail draws no person: Home lists them, in the app's person mark,
  // never a room's; one with no name as the app reads them, never by key.
  const person = { face: "icon", icon: "user-round", key: null };
  for (const what of ["person", "nameless"] as const)
    expect.soft(rail[what], `${what} in the rail`).toBeNull();
  expect.soft(home.person).toEqual({ name: "Sam Rivera", mark: person });
  expect.soft(home.nameless).toEqual({ name: "Person", mark: person });
  for (const words of [shown.all, ...shown.spoken])
    expect.soft(words).not.toContain(NAMELESS.slice(0, 8));

  // The quiet room is the rail's (as recent as its making); Home lists a
  // conversation by its last message, so not this one.
  expect.soft(rail.room).toEqual({
    name: "Quiet room",
    mark: { face: "icon", icon: "hash", key: null },
  });
  expect.soft(home.room).toBeNull();
  expect(errors).toEqual([]);
  await context.close();
});

/** What holds focus: its name, its test id, and whether it is the page. */
async function focusIsOn(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    const onPage =
      !el ||
      el === document.body ||
      el.matches(".pf-dashboard, .pf-home-scroll, .pf-home-base");
    return {
      name:
        el && !onPage
          ? (el.getAttribute("aria-label") ??
            el.textContent?.replace(/\s+/g, " ").trim() ??
            null)
          : null,
      page: onPage,
      testId: el?.getAttribute("data-testid") ?? null,
    };
  });
}

test("after the last answer, focus goes on to the next section's first row, else the message bar", async ({
  browser,
}) => {
  // One thing waiting; it is answered from the keyboard.
  const one = {
    managedPermissions: [
      permission("permission-release", "Run the release script"),
    ],
  };
  const answer = async (page: Page) => {
    const row = page.getByTestId("home-base-ask-permission:permission-release");
    await row.getByRole("button", { name: "Allow once", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(row).toHaveCount(0);
    await expect(page.locator(".pf-home-base-sentence")).toHaveText(
      /^Nothing is waiting on you\./,
    );
    return focusIsOn(page);
  };
  const seen: Record<string, unknown> = {};

  // Where you left off follows: its first row.
  {
    const { context, errors, page } = await boot(browser, { waiting: one });
    await settle(page);
    const below = await answer(page);
    seen.places = below;
    expect.soft(below.page).toBe(false);
    expect
      .soft(below.name)
      .toBe("Pick up luca-agent-network-v1, in Claude Code, 2m ago");
    expect(errors).toEqual([]);
    await context.close();
  }

  // Nothing follows: the message bar.
  {
    const { context, errors, page } = await boot(browser, {
      fixture: null,
      waiting: one,
    });
    await settle(page, { calm: true });
    await expect(page.locator(".pf-home-base-section")).toHaveCount(1);
    const bar = await answer(page);
    seen.bar = bar;
    expect.soft(bar.page).toBe(false);
    expect.soft(bar.testId).toBe("message-input");
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("fix-focus-after-last", seen);
});

test("Create on Home leaves Needs you's own line in the row's place, and it leaves as it does there", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser);
  await settle(page);
  const home = page.getByTestId("home-base");
  const row = page.getByTestId("home-base-ask-project:project-ghost");
  await expect(row).toBeVisible();
  // Waiting's rows, in order, and where the project's row stands.
  const slots = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".pf-home-base-asks > li")].map((li) =>
        li.querySelector("[data-testid='project-proposal-settled']")
          ? "line"
          : ((li as HTMLElement).dataset.askKey ?? "?"),
      ),
    );
  const before = await slots();
  const rowBox = await row.boundingBox();
  await row.getByRole("button", { name: "Create", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(row).toHaveCount(0, { timeout: 15_000 });

  // Needs you's own line, in its words, the way in focused.
  const line = home.getByTestId("project-proposal-settled");
  await expect(line).toHaveCount(1);
  await expect(line).toContainText("Ghost app is in your projects.");
  const open = line.getByTestId("project-proposal-open");
  await expect(open).toHaveText("Open Ghost app");
  await expect(open).toBeFocused();
  // In the row's place: its slot, its top, its words on the rows' edge.
  const after = await slots();
  const lineBox = await home
    .locator(".pf-home-base-asks > li")
    .filter({ has: page.getByTestId("project-proposal-settled") })
    .boundingBox();
  const edges = await page.evaluate(() => ({
    line: document
      .querySelector(".pf-home-base-asks .luca-project-settled__words")
      ?.getBoundingClientRect().x,
    rows: [
      ...document.querySelectorAll(
        ".pf-home-base-asks .luca-place-row-summary",
      ),
    ].map((name) => name.getBoundingClientRect().x),
  }));
  // Made, it no longer waits: five do now, and the sixth has come up.
  await expect(page.locator(".pf-home-base-sentence")).toHaveText(
    "Five things are waiting on you. Two tasks are in motion.",
  );
  const seen = { after, before, edges, lineBox, rowBox };
  measure("fix-project-created-line", seen);
  expect
    .soft(after.indexOf("line"))
    .toBe(before.indexOf("project:project-ghost"));
  expect.soft(after).toContain("proposal:proposal-images");
  expect
    .soft(Math.abs((lineBox?.y ?? 0) - (rowBox?.y ?? 0)))
    .toBeLessThanOrEqual(1);
  for (const x of edges.rows)
    expect.soft(Math.abs((edges.line ?? 0) - x)).toBeLessThanOrEqual(1);
  await still(page, path.join(PROOF, "fix-project-created-line-dark.png"));

  // It holds its place between its neighbours: the row at the top is
  // answered, and the line moves up with them, still after the run proposal.
  const top = page.getByTestId("home-base-ask-permission:permission-release");
  await top.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(top).toHaveCount(0);
  await expect(page.locator(".pf-home-base-sentence")).toHaveText(
    "Four things are waiting on you. Two tasks are in motion.",
  );
  const held = await slots();
  const at = held.indexOf("line");
  measure("fix-created-line-holds-place", {
    after,
    held,
    neighbours: [held[at - 1] ?? null, held[at + 1] ?? null],
  });
  expect(held[at - 1]).toBe("proposal:proposal-notes");
  expect(held[at + 1]).toBe("proposal:proposal-images");

  // It leaves as in Needs you: its own Dismiss, for good.
  await line.getByTestId("project-proposal-dismiss").click();
  await expect(line).toHaveCount(0);
  await expect(row).toHaveCount(0);

  // Made again, then the owner leaves the page: the line goes too.
  await page.evaluate(
    (seed) =>
      (
        window as Window & {
          __BUZZ_E2E_PUSH_PROJECT_PROPOSAL__?: (seed: unknown) => void;
        }
      ).__BUZZ_E2E_PUSH_PROJECT_PROPOSAL__?.(seed),
    {
      ...WAITING.projectProposals[0],
      projectName: "Field notes",
      requestId: "project-field",
    },
  );
  const field = page.getByTestId("home-base-ask-project:project-field");
  await expect(field).toBeVisible({ timeout: 15_000 });
  await field.getByRole("button", { name: "Create", exact: true }).click();
  await expect(line).toContainText("Field notes is in your projects.", {
    timeout: 15_000,
  });
  await page.goto("/#/needs-you");
  await expect(page.getByTestId("needs-you-card")).toBeVisible();
  await page.goto("/#/dashboard");
  await expect(home.locator(".pf-home-base-section").first()).toBeVisible();
  await expect(line).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});

/* ── WP-68: the lists of asks say when they have answered ────────────── */

/** The five lists Waiting on you gathers, by the command that reads each;
 *  the paused exchange is read back by its own after the relay's catch-up. */
const LISTS = {
  permissions: "list_pending_managed_permissions",
  questions: "list_pending_managed_inputs",
  proposals: "list_all_runtime_task_proposals",
  projects: "list_project_proposals",
  paused: "get_exchange",
} as const;
type ListName = keyof typeof LISTS;

/** Every row the seeded lists hold, in Needs you's order, and whose each is. */
const ROWS: Array<[string, ListName]> = [
  ["permission:permission-release", "permissions"],
  ["question:question-word", "questions"],
  [`exchange:${"2".repeat(64)}`, "paused"],
  ["proposal:proposal-notes", "proposals"],
  ["project:project-ghost", "projects"],
  ["proposal:proposal-images", "proposals"],
];

/** The rows Waiting on you shows when these lists could not be read: the
 *  first five of the rest. */
const shownWithout = (failed: readonly ListName[]) =>
  ROWS.filter(([, list]) => !failed.includes(list))
    .map(([key]) => key)
    .slice(0, 5);

const SENTENCE = "Six things are waiting on you. Two tasks are in motion.";
const NOT_EVERYTHING =
  "Not everything waiting on you could be loaded. Two tasks are in motion.";

/** What Home did as it arrived: each time Waiting on you came or went and
 *  the rows it came with, each wording the sentence had, when the line
 *  saying a list failed first showed, where the top stood at its first
 *  paint, each place the first section below Waiting on you's stood, and
 *  each new arrangement of every section and each new height or wording of
 *  the paragraph under the headline (WP-68 round 2). */
async function watchArrival(page: Page) {
  await page.addInitScript(() => {
    type Box = { y: number; height: number } | null;
    const seen = {
      below: [] as { at: number; name: string; y: number }[],
      failedLine: null as number | null,
      layout: [] as { at: number; sections: [string, number][] }[],
      paragraph: [] as { at: number; height: number; text: string }[],
      sentences: [] as { at: number; text: string }[],
      top: null as { headline: Box; read: Box } | null,
      waiting: [] as { at: number; keys: string[]; present: boolean }[],
    };
    (window as Window & { __ARRIVAL__?: unknown }).__ARRIVAL__ = seen;
    const box = (selector: string): Box => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      return rect ? { height: rect.height, y: rect.y } : null;
    };
    let present = false;
    new MutationObserver(() => {
      const at = performance.now();
      const home = document.querySelector("[data-testid='home-base']");
      if (!home) return;
      if (!seen.top && home.querySelector(".pf-home-base-read"))
        seen.top = {
          headline: box(".pf-home-base-headline"),
          read: box(".pf-home-base-read"),
        };
      const section = [...home.querySelectorAll(".pf-home-base-section")].find(
        (each) => each.querySelector("h2")?.textContent === "Waiting on you",
      );
      if (Boolean(section) !== present) {
        present = Boolean(section);
        seen.waiting.push({
          at,
          keys: [
            ...(section?.querySelectorAll(".pf-home-base-asks > li") ?? []),
          ].map((li) => (li as HTMLElement).dataset.askKey ?? "line"),
          present,
        });
      }
      const next = [...home.querySelectorAll(".pf-home-base-section")].find(
        (each) => each !== section,
      );
      if (next) {
        const name = next.querySelector("h2")?.firstChild?.textContent ?? "";
        const { y } = next.getBoundingClientRect();
        const last = seen.below.at(-1);
        if (last?.name !== name || last.y !== y)
          seen.below.push({ at, name, y });
      }
      const sections = [...home.querySelectorAll(".pf-home-base-section")].map(
        (each): [string, number] => [
          each.querySelector("h2")?.firstChild?.textContent ?? "",
          each.getBoundingClientRect().y,
        ],
      );
      if (
        JSON.stringify(sections) !==
        JSON.stringify(seen.layout.at(-1)?.sections ?? [])
      )
        seen.layout.push({ at, sections });
      const read = home.querySelector(".pf-home-base-read");
      if (read) {
        const { height } = read.getBoundingClientRect();
        const text = read.textContent ?? "";
        const was = seen.paragraph.at(-1);
        if (was?.height !== height || was.text !== text)
          seen.paragraph.push({ at, height, text });
      }
      const text =
        home.querySelector(".pf-home-base-sentence")?.textContent ?? "";
      if (text !== (seen.sentences.at(-1)?.text ?? ""))
        seen.sentences.push({ at, text });
      if (
        seen.failedLine === null &&
        [...home.querySelectorAll(".pf-home-base-failed")].some((line) =>
          line.textContent?.startsWith("Some of what"),
        )
      )
        seen.failedLine = at;
    }).observe(document, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
}

/** What the watcher saw, when Home first drew, and where the top stands now. */
async function arrival(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      return rect ? { height: rect.height, y: rect.y } : null;
    };
    const w = window as Window & {
      __ARRIVAL__?: {
        below: { at: number; name: string; y: number }[];
        failedLine: number | null;
        layout: { at: number; sections: [string, number][] }[];
        paragraph: { at: number; height: number; text: string }[];
        sentences: { at: number; text: string }[];
        top: Record<string, { height: number; y: number } | null> | null;
        waiting: { at: number; keys: string[]; present: boolean }[];
      };
      __HOME_SEEN__?: Record<string, number>;
    };
    return {
      ...(w.__ARRIVAL__ ?? {
        below: [],
        failedLine: null,
        layout: [],
        paragraph: [],
        sentences: [],
        top: null,
        waiting: [],
      }),
      home: w.__HOME_SEEN__?.page ?? null,
      now: {
        headline: box(".pf-home-base-headline"),
        read: box(".pf-home-base-read"),
      },
    };
  });
}

/** How far the first section below Waiting on you's place was pushed, and
 *  how many times it moved: Waiting on you coming late may push it, once. */
function pushedBelow(seen: Awaited<ReturnType<typeof arrival>>) {
  const name = seen.below.at(-1)?.name ?? null;
  const places = seen.below.filter((each) => each.name === name);
  return {
    moves: Math.max(0, places.length - 1),
    name,
    px: (places.at(-1)?.y ?? 0) - (places[0]?.y ?? 0),
  };
}

/** How often each list has been read so far. */
async function reads(page: Page) {
  const calls = await page.evaluate(
    () =>
      (window as Window & { __LISTS__?: { calls: Record<string, number> } })
        .__LISTS__?.calls ?? {},
  );
  return Object.fromEntries(
    Object.entries(LISTS).map(([list, command]) => [list, calls[command] ?? 0]),
  ) as Record<ListName, number>;
}

/** Waiting on you's rows, in order, as their keys. */
const slotsOf = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".pf-home-base-asks > li")].map(
      (li) => (li as HTMLElement).dataset.askKey ?? "line",
    ),
  );

for (const [list, command] of Object.entries(LISTS) as [ListName, string][])
  test(`WP-68, ${list} 2.5 s late: no number before it is known, nothing above moves, Waiting on you comes once in its final order`, async ({
    browser,
  }) => {
    const { context, errors, page } = await boot(browser, {
      hold: { [command]: 2500 },
      watch: true,
    });
    await settle(page);
    const sentence = page.locator(".pf-home-base-sentence");
    await expect(sentence).toHaveText(SENTENCE, { timeout: 15_000 });
    const [key] = ROWS.find(([, each]) => each === list) ?? [];
    await expect(page.getByTestId(`home-base-ask-${key}`)).toBeVisible();
    const seen = await arrival(page);
    const pushed = pushedBelow(seen);
    measure(`late-${list}`, { ...seen, pushed });
    // The sentence said nothing until the list answered, and then its
    // final words only.
    expect(seen.sentences.map((each) => each.text)).toEqual([SENTENCE]);
    expect(seen.sentences[0]?.at).toBeGreaterThanOrEqual(2500);
    // Waiting on you came once, after the list answered, its rows in their
    // final order.
    expect(seen.waiting.map((each) => each.present)).toEqual([true]);
    expect(seen.waiting[0]?.at).toBeGreaterThanOrEqual(2500);
    expect(seen.waiting[0]?.keys).toEqual(shownWithout([]));
    // Nothing above it moved: the headline, the greeting and the line the
    // sentence came into stand where they stood at the first paint.
    expect(seen.now).toEqual(seen.top);
    // What is below it was pushed down once at most, as it came.
    expect(pushed.moves).toBeLessThanOrEqual(1);
    expect(errors).toEqual([]);
    await context.close();
  });

for (const failed of [
  ...Object.keys(LISTS).map((list) => [list as ListName]),
  Object.keys(LISTS) as ListName[],
])
  test(`WP-68, ${failed.length > 1 ? "all five" : failed[0]} failing: the line, Try again reads only what failed, the words, and back to normal`, async ({
    browser,
  }) => {
    const commands = failed.map((list) => LISTS[list]);
    const { context, errors, page } = await boot(browser, { fail: commands });
    await settle(page);
    const waiting = page.getByRole("region", { name: "Waiting on you" });
    const line = waiting.locator(".pf-home-base-failed");
    const sentence = page.locator(".pf-home-base-sentence");
    await expect(line).toHaveText(
      "Some of what's waiting could not be loaded. Try again",
    );
    await expect(sentence).toHaveText(NOT_EVERYTHING);
    const rows = await slotsOf(page);
    expect(rows).toEqual(shownWithout(failed));
    // With nothing to show, the section is its heading and that line.
    if (rows.length === 0) {
      await expect(waiting.locator("ul")).toHaveCount(0);
      await expect(
        waiting.getByRole("heading", { name: "Waiting on you" }),
      ).toBeVisible();
    }
    await still(
      page,
      path.join(
        PROOF,
        `failed-${failed.length > 1 ? "all" : failed[0]}-dark.png`,
      ),
    );

    // The lists can be read now: Try again reads only those that failed.
    const before = await reads(page);
    await page.evaluate((commands) => {
      const lists = (
        window as Window & { __LISTS__?: { answer: (command: string) => void } }
      ).__LISTS__;
      for (const command of commands) lists?.answer(command);
    }, commands);
    await line.getByRole("button", { name: "Try again" }).click();
    await expect(line).toHaveCount(0, { timeout: 15_000 });
    await expect(sentence).toHaveText(SENTENCE);
    expect(await slotsOf(page)).toEqual(shownWithout([]));
    const after = await reads(page);
    const readAgain = Object.fromEntries(
      (Object.keys(LISTS) as ListName[]).map((list) => [
        list,
        after[list] - before[list],
      ]),
    );
    measure(`failed-${failed.length > 1 ? "all" : failed[0]}`, {
      readAgain,
      rows,
    });
    for (const list of Object.keys(LISTS) as ListName[])
      expect(readAgain[list] > 0, `${list} read again`).toBe(
        failed.includes(list),
      );
    expect(errors).toEqual([]);
    await context.close();
  });

test("WP-68: a list that never answers is shown as failed at eight seconds, and its rows replace the line when it answers", async ({
  browser,
}) => {
  const command = LISTS.permissions;
  const { context, errors, page } = await boot(browser, {
    never: [command],
    watch: true,
  });
  await settle(page);
  const waiting = page.getByRole("region", { name: "Waiting on you" });
  const line = waiting.locator(".pf-home-base-failed");
  const sentence = page.locator(".pf-home-base-sentence");
  await expect(line).toBeVisible({ timeout: 15_000 });
  await expect(sentence).toHaveText(NOT_EVERYTHING);
  expect(await slotsOf(page)).toEqual(shownWithout(["permissions"]));
  const seen = await arrival(page);

  // It answers after all: its row comes, and the line and the words go.
  await page.evaluate((command) => {
    (
      window as Window & { __LISTS__?: { answer: (command: string) => void } }
    ).__LISTS__?.answer(command);
  }, command);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(
    page.getByTestId("home-base-ask-permission:permission-release"),
  ).toBeVisible();
  await expect(sentence).toHaveText(SENTENCE);
  const shownAfter =
    seen.failedLine !== null && seen.home !== null
      ? Math.round(seen.failedLine - seen.home)
      : null;
  const pushed = pushedBelow(seen);
  measure("never-answers", { pushed, seen, shownAfter });
  // Shown as failed eight seconds after Home began, and not before.
  expect(shownAfter).toBeGreaterThanOrEqual(7900);
  expect(shownAfter).toBeLessThan(9500);
  expect(seen.sentences.map((each) => each.text)).toEqual([NOT_EVERYTHING]);
  expect(seen.waiting.map((each) => each.present)).toEqual([true]);
  expect(seen.now).toEqual(seen.top);
  expect(pushed.moves).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-68: with every list quick, Waiting on you, the sections under it and the sentence come once, together, and nothing is pushed", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, { watch: true });
  // Opens the conversation with Luca a moment after Home first draws, as a
  // first run does: Home then reads its sessions too.
  await settle(page);
  const sentence = page.locator(".pf-home-base-sentence");
  await expect(sentence).toHaveText(SENTENCE);
  await page.waitForTimeout(1500);
  const seen = await arrival(page);
  const pushed = pushedBelow(seen);
  measure("quick", { ...seen, pushed });
  expect(seen.waiting.map((each) => each.present)).toEqual([true]);
  expect(seen.sentences.map((each) => each.text)).toEqual([SENTENCE]);
  expect(seen.now).toEqual(seen.top);
  // Round 2: the sections under Waiting on you wait for it, so all of it
  // comes in one render, with the sentence, and nothing is pushed.
  expect(seen.below[0]?.at).toBe(seen.waiting[0]?.at);
  expect(seen.sentences[0]?.at).toBe(seen.waiting[0]?.at);
  expect(pushed).toMatchObject({ moves: 0, px: 0 });
  expect(errors).toEqual([]);
  await context.close();
});

/** Every section's place on the page, from the first time it was drawn to
 *  now: when it was drawn, how many times it moved and when it last did, and
 *  how far in all (WP-68 round 2). */
function sectionMoves(seen: Awaited<ReturnType<typeof arrival>>) {
  const moves: Record<
    string,
    {
      drawn: number;
      first: number;
      moved: number | null;
      moves: number;
      px: number;
    }
  > = {};
  for (const { at, sections } of seen.layout)
    for (const [name, y] of sections) {
      const was = moves[name];
      if (!was)
        moves[name] = { drawn: at, first: y, moved: null, moves: 0, px: 0 };
      else if (was.first + was.px !== y)
        moves[name] = {
          ...was,
          moved: at,
          moves: was.moves + 1,
          px: y - was.first,
        };
    }
  return moves;
}

test("WP-68 round 2: on a quick day the page under the paragraph is drawn once and nothing in it moves", async ({
  browser,
}) => {
  // Nothing is done to the page once it opens, so whatever moves would be
  // Home's own arriving.
  const { context, errors, page } = await boot(browser, { watch: true });
  await expect(page.locator(".pf-home-base-sentence")).toBeVisible({
    timeout: 15_000,
  });
  await page.waitForTimeout(2500);
  const seen = await arrival(page);
  const moved = sectionMoves(seen);
  measure("quick-untouched", { ...seen, moved });
  // Every section came in the same render, Waiting on you first.
  const first = seen.layout[0];
  expect(first?.sections.map(([name]) => name)).toEqual([
    "Waiting on you",
    "Where you left off",
    "In motion",
  ]);
  expect(first?.at).toBe(seen.waiting[0]?.at);
  expect(seen.sentences[0]?.at).toBe(first?.at);
  // And none of them moved after.
  for (const [name, each] of Object.entries(moved))
    expect(each, name).toMatchObject({ moves: 0, px: 0 });
  expect(seen.now).toEqual(seen.top);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-68 round 2: a slow list: the sections come at their one second, then Waiting on you pushes them once", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    hold: { [LISTS.permissions]: 4000 },
    watch: true,
  });
  await expect(page.locator(".pf-home-base-sentence")).toHaveText(SENTENCE, {
    timeout: 15_000,
  });
  await page.waitForTimeout(500);
  const seen = await arrival(page);
  const pushed = pushedBelow(seen);
  const came =
    seen.below[0] && seen.home !== null
      ? Math.round(seen.below[0].at - seen.home)
      : null;
  measure("slow-list", { ...seen, came, pushed });
  // The sections waited for the lists, but not past their one second.
  expect(came).toBeGreaterThanOrEqual(900);
  expect(came).toBeLessThan(1600);
  // Waiting on you came when its list answered, and pushed them, once.
  expect(seen.waiting.map((each) => each.present)).toEqual([true]);
  expect(seen.waiting[0]?.at).toBeGreaterThanOrEqual(4000);
  expect(pushed.moves).toBe(1);
  expect(pushed.px).toBeGreaterThan(0);
  expect(seen.now).toEqual(seen.top);
  expect(errors).toEqual([]);
  await context.close();
});

/** One task's own news, as the backend sends it when a task moves: the
 *  first of the fixture's tasks, which is working. */
async function taskNews(page: Page) {
  await page.evaluate(() => {
    const w = window as Window & {
      __BUZZ_E2E_EMIT_TAURI_EVENT__?: (event: string, payload: unknown) => void;
      __BUZZ_E2E_HARNESS_DASHBOARD__?: HarnessDashboardFixture;
    };
    const [task] = w.__BUZZ_E2E_HARNESS_DASHBOARD__?.tasks ?? [];
    w.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
      "luca://runtime-task",
      structuredClone(task),
    );
  });
}

test("WP-68: a task's own news before the task list is read gives the sentence no number", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    hold: { list_all_runtime_tasks: 2500 },
    watch: true,
  });
  // Home is drawn and the task list's read is held; a task moves.
  await taskNews(page);
  await settle(page);
  const sentence = page.locator(".pf-home-base-sentence");
  await expect(sentence).toHaveText(SENTENCE, { timeout: 15_000 });
  const seen = await arrival(page);
  measure("task-news-before-read", seen);
  expect(seen.sentences.map((each) => each.text)).toEqual([SENTENCE]);
  expect(seen.sentences[0]?.at).toBeGreaterThanOrEqual(2500);
  expect(seen.now).toEqual(seen.top);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-68: after the task list fails, a task's own news does not bring back what is in motion; a read does", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fail: ["list_all_runtime_tasks"],
  });
  await settle(page);
  const sentence = page.locator(".pf-home-base-sentence");
  await expect(sentence).toHaveText("Six things are waiting on you.");
  await taskNews(page);
  await expect(
    page
      .getByRole("region", { name: "In motion" })
      .getByText("Mapping the app"),
  ).toBeVisible();
  await page.waitForTimeout(500);
  await expect(sentence).toHaveText("Six things are waiting on you.");
  // The list is read again and answers: the sentence says what is in motion.
  await page.evaluate(async () => {
    const w = window as Window & {
      __BUZZ_E2E_QUERY_CLIENT__?: {
        invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
      };
      __LISTS__?: { answer: (command: string) => void };
    };
    w.__LISTS__?.answer("list_all_runtime_tasks");
    await w.__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries({
      queryKey: ["runtime-tasks-all"],
    });
  });
  await expect(sentence).toHaveText(SENTENCE);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-68 round 2: In motion's failure line follows the task list's standing: a task's own news shows its row with the line still under it, and a read that works clears it", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fail: ["list_all_runtime_tasks"],
  });
  await settle(page);
  const motion = page.getByRole("region", { name: "In motion" });
  const line = motion.locator(".pf-home-base-failed");
  const sentence = page.locator(".pf-home-base-sentence");
  await expect(line).toHaveText("Your tasks could not be loaded. Try again");
  await expect(motion.locator("li")).toHaveCount(0);
  // A task moves: its row shows, and the line stays under it, for the
  // list itself has still not been read.
  await taskNews(page);
  await expect(motion.getByText("Mapping the app")).toBeVisible();
  await page.waitForTimeout(500);
  await expect(line).toHaveText("Your tasks could not be loaded. Try again");
  const order = await motion.evaluate((section) =>
    [...section.children].map((each) => each.tagName.toLowerCase()),
  );
  await expect(sentence).toHaveText("Six things are waiting on you.");
  // The list can be read now: Try again reads it, and the line goes.
  await page.evaluate(() =>
    (
      window as Window & { __LISTS__?: { answer: (command: string) => void } }
    ).__LISTS__?.answer("list_all_runtime_tasks"),
  );
  await line.getByRole("button", { name: "Try again" }).click();
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(sentence).toHaveText(SENTENCE);
  await expect(motion.locator("li")).toHaveCount(2);
  measure("in-motion-failure-follows-standing", { order });
  // The heading, the row, then the line.
  expect(order).toEqual(["h2", "ul", "p"]);
  expect(errors).toEqual([]);
  await context.close();
});

/** Where focus is: the section and which of its rows, the message bar, or
 *  the page itself (WP-68 round 2). */
const whereFocusIs = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    const section = el?.closest(".pf-home-base-section");
    const row = el?.closest("li");
    return {
      bar: el?.getAttribute("data-testid") === "message-input",
      name:
        el?.getAttribute("aria-label") ??
        el?.textContent?.replace(/\s+/g, " ").trim() ??
        null,
      page:
        !el ||
        el === document.body ||
        el.matches(".pf-dashboard, .pf-home-scroll, .pf-home-base"),
      row:
        row && section
          ? [...section.querySelectorAll(":scope > ul > li")].indexOf(row)
          : null,
      section: section?.querySelector("h2")?.firstChild?.textContent ?? null,
    };
  });

/** Lets these commands answer from now on. */
const answerNow = (page: Page, commands: readonly string[]) =>
  page.evaluate((commands) => {
    const lists = (
      window as Window & { __LISTS__?: { answer: (command: string) => void } }
    ).__LISTS__;
    for (const command of commands) lists?.answer(command);
  }, commands);

/** Presses a line's Try again from the keyboard while its read still fails:
 *  whether the line stayed all the while (its own button, never one drawn
 *  again), and where focus is once the read has failed again (most of the
 *  app's reads try once more, a second later). */
async function tryAgainFailing(page: Page, line: Locator) {
  const button = line.getByRole("button", { name: "Try again" });
  await button.evaluate((each) => {
    each.dataset.pressedBefore = "";
  });
  await button.focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2500);
  return {
    focus: await whereFocusIs(page),
    stayed: await page.evaluate(() =>
      Boolean(document.querySelector("[data-pressed-before]")),
    ),
  };
}

/** Presses a line's Try again from the keyboard once its read works: where
 *  focus is in the render the line goes in (rows read later may still come
 *  in above it), and a moment later. */
async function tryAgain(page: Page, line: Locator) {
  await line.evaluate((gone) => {
    const w = window as Window & { __LINE_GONE__?: unknown };
    w.__LINE_GONE__ = null;
    const watch = new MutationObserver(() => {
      if (gone.isConnected) return;
      watch.disconnect();
      const el = document.activeElement as HTMLElement | null;
      const section = el?.closest(".pf-home-base-section");
      const row = el?.closest("li");
      w.__LINE_GONE__ = {
        bar: el?.getAttribute("data-testid") === "message-input",
        name: el?.getAttribute("aria-label") ?? null,
        page:
          !el ||
          el === document.body ||
          el.matches(".pf-dashboard, .pf-home-scroll, .pf-home-base"),
        row:
          row && section
            ? [...section.querySelectorAll(":scope > ul > li")].indexOf(row)
            : null,
        section: section?.querySelector("h2")?.firstChild?.textContent ?? null,
      };
    });
    watch.observe(document, { childList: true, subtree: true });
  });
  await line.getByRole("button", { name: "Try again" }).focus();
  await page.keyboard.press("Enter");
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  return {
    gone: await page.evaluate(
      () => (window as Window & { __LINE_GONE__?: unknown }).__LINE_GONE__,
    ),
    later: await whereFocusIs(page),
  };
}

/** A fixture whose Codex sessions cannot be read (a harness the fixture
 *  does not know is a failed read of that list). */
const withoutCodex = () => {
  const fixture = harness();
  delete (fixture.lists as Partial<typeof fixture.lists>).codex;
  return fixture;
};

/** Each of Home's failure lines: how to make it, where it is, how its read
 *  comes to work, and where focus goes after a Try again that works. */
const TRY_AGAIN_CASES: Array<{
  name: string;
  boot: Boot;
  line: (page: Page) => Locator;
  works: (page: Page) => Promise<unknown>;
  focus: Record<string, unknown>;
  /** Whether the console stays quiet: a failed read of the conversations
   *  is also the rail's, which says so there. */
  quiet?: boolean;
}> = [
  {
    // Its rows come back: the first of them.
    name: "waiting",
    boot: { fail: [LISTS.permissions] },
    line: (page) =>
      page
        .getByRole("region", { name: "Waiting on you" })
        .locator(".pf-home-base-failed"),
    works: (page) => answerNow(page, [LISTS.permissions]),
    focus: { page: false, row: 0, section: "Waiting on you" },
  },
  {
    // Nothing in it once read: it goes, and focus goes on to the next
    // section's first row.
    name: "waiting, nothing in it",
    boot: { fail: Object.values(LISTS), waiting: {} },
    line: (page) =>
      page
        .getByRole("region", { name: "Waiting on you" })
        .locator(".pf-home-base-failed"),
    works: (page) => answerNow(page, Object.values(LISTS)),
    focus: { page: false, row: 0, section: "Where you left off" },
  },
  {
    name: "a harness's sessions",
    boot: { fixture: withoutCodex() },
    line: (page) =>
      page.locator(".pf-home-base-failed", {
        hasText: "Codex sessions could not be loaded.",
      }),
    works: (page) =>
      page.evaluate((list) => {
        const runtime = window as Window & {
          __BUZZ_E2E_HARNESS_DASHBOARD__?: HarnessDashboardFixture;
        };
        if (runtime.__BUZZ_E2E_HARNESS_DASHBOARD__)
          runtime.__BUZZ_E2E_HARNESS_DASHBOARD__.lists.codex = list;
      }, harness().lists.codex),
    focus: { page: false, row: 0, section: "Where you left off" },
  },
  {
    name: "conversations",
    boot: { fail: ["get_channels"] },
    line: (page) =>
      page.locator(".pf-home-base-failed", {
        hasText: "Conversations could not be loaded.",
      }),
    works: (page) => answerNow(page, ["get_channels"]),
    focus: { page: false, row: 0, section: "Where you left off" },
    quiet: false,
  },
  {
    name: "in motion",
    boot: { fail: ["list_all_runtime_tasks"] },
    line: (page) =>
      page
        .getByRole("region", { name: "In motion" })
        .locator(".pf-home-base-failed"),
    works: (page) => answerNow(page, ["list_all_runtime_tasks"]),
    focus: { page: false, row: 0, section: "In motion" },
  },
  {
    // Nothing moving once read: nothing follows it, so the message bar.
    name: "in motion, nothing moving",
    boot: {
      fail: ["list_all_runtime_tasks"],
      fixture: { ...harness(), tasks: [] },
    },
    line: (page) =>
      page
        .getByRole("region", { name: "In motion" })
        .locator(".pf-home-base-failed"),
    works: (page) => answerNow(page, ["list_all_runtime_tasks"]),
    focus: { bar: true, page: false },
  },
  {
    // Nothing follows: the message bar.
    name: "the tools on this Mac",
    boot: { fail: ["list_runtime_connection_status"] },
    line: (page) =>
      page.locator(".pf-home-base-failed", {
        hasText: "The tools on this Mac could not be checked.",
      }),
    works: (page) => answerNow(page, ["list_runtime_connection_status"]),
    focus: { bar: true, page: false },
  },
];

test("WP-68 round 2: a Try again that fails keeps its line and focus; one that works sends focus to the first row of its section, else on down the page, never to the page", async ({
  browser,
}) => {
  const seen: Record<string, unknown> = {};
  for (const each of TRY_AGAIN_CASES) {
    const { context, errors, page } = await boot(browser, each.boot);
    await settle(page);
    const line = each.line(page);
    await expect(line, each.name).toBeVisible();
    // Its read still fails: the line stays, and focus on its Try again.
    const failingStill = await tryAgainFailing(page, line);
    await expect(line, each.name).toBeVisible();
    // Its read works: the line goes, and focus goes on.
    await each.works(page);
    const after = await tryAgain(page, line);
    seen[each.name] = { after, failingStill };
    expect
      .soft(failingStill, `${each.name}: a Try again that fails`)
      .toMatchObject({
        focus: { name: "Try again", page: false },
        stayed: true,
      });
    expect
      .soft(after.gone, `${each.name}: a Try again that works`)
      .toMatchObject(each.focus);
    expect
      .soft(after.later, `${each.name}: and focus stays`)
      .toMatchObject({ page: false });
    if (each.quiet !== false) expect(errors, each.name).toEqual([]);
    await context.close();
  }
  measure("focus-after-try-again", seen);
});

/** The paragraph under the headline: how many lines tall it is, how many
 *  lines its words take (by where the words themselves are drawn, never the
 *  boxes around them), and one line's height. A line it holds with no words
 *  on it is a blank one. */
const paragraphOf = (page: Page) =>
  page.evaluate(() => {
    const read = document.querySelector(".pf-home-base-read");
    if (!read) return null;
    const line = Number.parseFloat(getComputedStyle(read).lineHeight);
    const box = read.getBoundingClientRect();
    const drawn: DOMRect[] = [];
    const texts = document.createTreeWalker(read, NodeFilter.SHOW_TEXT);
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(text);
      drawn.push(
        ...[...range.getClientRects()].filter((rect) => rect.width > 0),
      );
    }
    const wordLines = new Set(
      drawn.map((rect) =>
        Math.floor((rect.top + rect.height / 2 - box.top) / line),
      ),
    ).size;
    const lines = Math.round(box.height / line);
    return {
      blankLines: lines - wordLines,
      height: box.height,
      line,
      lines,
      wordLines,
      words: read.textContent,
    };
  });

/** Each time the paragraph's height changed after its first paint, from
 *  what to what, and when. */
const heightChanges = (seen: Awaited<ReturnType<typeof arrival>>) =>
  seen.paragraph.flatMap((each, index) => {
    const was = seen.paragraph[index - 1];
    return was && was.height !== each.height
      ? [{ at: each.at, from: was.height, to: each.height }]
      : [];
  });

/** The paragraph's four cases: the usual words and the words for a list that
 *  failed, each coming with the first sections or after them. */
const PARAGRAPH_CASES = {
  "usual, with the sections": { lists: {}, words: SENTENCE },
  "usual, later": {
    lists: { hold: { [LISTS.permissions]: 2500 } },
    words: SENTENCE,
  },
  "failure, with the sections": {
    lists: { fail: [LISTS.permissions] },
    words: NOT_EVERYTHING,
  },
  "failure, later": {
    lists: { never: [LISTS.permissions] },
    words: NOT_EVERYTHING,
  },
} satisfies Record<string, { lists: Lists; words: string }>;

for (const [width, height] of [
  [1280, 800],
  [900, 700],
  [800, 500],
] as const)
  test(`WP-68 round 2: at ${width}, no room under the greeting: the paragraph is as tall as its words, and grows only with them`, async ({
    browser,
  }) => {
    const record: Record<string, unknown> = {};
    for (const [label, { lists, words }] of Object.entries(PARAGRAPH_CASES)) {
      const { context, errors, page } = await boot(browser, {
        ...lists,
        height,
        name: "Riley",
        watch: true,
        width,
      });
      await expect(page.locator(".pf-home-base-sentence")).toHaveText(words, {
        timeout: 15_000,
      });
      await page.waitForTimeout(300);
      const seen = await arrival(page);
      const paragraph = await paragraphOf(page);
      const changes = heightChanges(seen);
      const moved = sectionMoves(seen);
      const wordsAt = seen.sentences[0]?.at ?? null;
      const sectionsAt = seen.layout[0]?.at ?? null;
      // Which came first follows the Mac's load, not the case (WP-68 round
      // 3): the words with the first sections, or after them.
      const together = wordsAt === sectionsAt;
      // Whether the words were already there when the paragraph first drew:
      // Home can read a list the app has already read (WP-88, one shared
      // reader), and then its first paint carries them.
      const firstPaint = seen.paragraph[0] ?? null;
      const wordsAtFirstPaint =
        wordsAt !== null && firstPaint !== null && wordsAt <= firstPaint.at;
      record[label] = {
        came: together ? "together" : "words after",
        changes,
        firstPaint,
        firstPaintSentence: wordsAtFirstPaint
          ? (seen.sentences[0]?.text ?? "")
          : "",
        wordsAtFirstPaint,
        moved,
        paragraph,
        sectionsAt,
        wordsAt,
      };
      // No blank line, before the words or after: the paragraph is as tall
      // as what it says.
      expect(paragraph?.blankLines, `${label}: no blank line`).toBe(0);
      if (wordsAtFirstPaint) {
        // The words came with its first paint: it is as tall as its words
        // from the start, and its height never changes.
        expect(
          firstPaint?.height,
          `${label}: first paint is the paragraph's full height`,
        ).toBe(paragraph?.height);
        expect(changes.length, `${label}: never changes`).toBe(0);
      } else {
        expect(
          firstPaint?.height,
          `${label}: the greeting alone is one line`,
        ).toBe(paragraph?.line);
        // Its height changed once at most, by one line, in the render the
        // words came in.
        expect(changes.length, label).toBeLessThanOrEqual(1);
        for (const change of changes) {
          expect(change.at, `${label}: with its words`).toBe(wordsAt);
          expect(change.to - change.from, label).toBe(paragraph?.line);
        }
      }
      if (together) {
        // The words came with the first sections: nothing moved.
        for (const [name, each] of Object.entries(moved))
          expect(each.moves, `${label}: ${name}`).toBe(0);
      } else {
        // The words came after: what moved, moved once, with them.
        expect(wordsAt ?? 0, label).toBeGreaterThan(sectionsAt ?? 0);
        for (const [name, each] of Object.entries(moved)) {
          expect(each.moves, `${label}: ${name}`).toBeLessThanOrEqual(1);
          if (each.moves) expect(each.moved, `${label}: ${name}`).toBe(wordsAt);
        }
      }
      expect(seen.now.headline, label).toEqual(seen.top?.headline);
      if (width === 900 && label === "usual, with the sections") {
        // What a person sees: their conversation with Luca, and the rest.
        await settle(page);
        expect((await paragraphOf(page))?.blankLines).toBe(0);
        await still(page, path.join(PROOF, "wp68r2-no-room-900-dark.png"));
      }
      expect(errors, label).toEqual([]);
      await context.close();
    }
    measure(`paragraph-${width}`, record);
  });

/** WP-68: how often the chat renders. Run with HOME_BASE_RENDERS=before
 *  against a build of the release (HOME_BASE_COMMIT naming it), then with
 *  HOME_BASE_RENDERS=after against this one, which compares and fails
 *  without that base. */
const RENDERS = process.env.HOME_BASE_RENDERS;

/** Counts every React commit, those in which any component rendered
 *  (`working`), every component that rendered, and those inside the page's
 *  `main`, through the hook React DevTools uses: a component rendered when
 *  it is new or did work, and a subtree React passed over is not visited. */
async function countRenders(page: Page) {
  await page.addInitScript(() => {
    type Fiber = {
      alternate: Fiber | null;
      child: Fiber | null;
      flags: number;
      sibling: Fiber | null;
      stateNode: unknown;
      tag: number;
    };
    const counts = { commits: 0, inside: 0, renders: 0, working: 0 };
    (window as Window & { __RENDERS__?: unknown }).__RENDERS__ = counts;
    const COMPONENTS = new Set([0, 1, 11, 14, 15]);
    const PERFORMED_WORK = 1;
    const HOST = 5;
    const firstNode = (fiber: Fiber) => {
      for (let at: Fiber | null = fiber; at; at = at.child)
        if (at.tag === HOST) return at.stateNode as Node;
      return null;
    };
    const walk = (next: Fiber, prev: Fiber | null, within: Element | null) => {
      const rendered =
        prev === null || (next.flags & PERFORMED_WORK) === PERFORMED_WORK;
      if (rendered && COMPONENTS.has(next.tag)) {
        counts.renders += 1;
        const node = firstNode(next);
        if (within && node && within.contains(node)) counts.inside += 1;
      }
      if (prev !== null && next.child === prev.child) return;
      for (let child = next.child; child; child = child.sibling)
        walk(child, child.alternate, within);
    };
    (
      window as Window & { __REACT_DEVTOOLS_GLOBAL_HOOK__?: unknown }
    ).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      checkDCE() {},
      inject: () => 1,
      onCommitFiberRoot(_id: number, root: { current: Fiber }) {
        counts.commits += 1;
        const rendered = counts.renders;
        walk(
          root.current,
          root.current.alternate,
          document.querySelector("main"),
        );
        if (counts.renders > rendered) counts.working += 1;
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      renderers: new Map(),
      supportsFiber: true,
    };
  });
}

test("WP-68: the chat renders no more often than before", async ({
  browser,
}) => {
  test.skip(!RENDERS, "A measure, run on its own against two builds.");
  type Counts = Record<string, number>;
  const runs: Array<Record<"answered" | "denied" | "opened", Counts>> = [];
  for (let run = 0; run < 3; run += 1) {
    const { context, errors, page } = await bootOff(
      browser,
      `/channels/${GENERAL}`,
      async (page) => {
        await expect(
          page.getByTestId("conversation-activity-shelf"),
        ).toBeVisible();
        await composerSettled(page);
      },
      { count: true, waiting: ASKED_IN_GENERAL },
    );
    const counted = () =>
      page.evaluate(() => ({
        ...((window as Window & { __RENDERS__?: Record<string, number> })
          .__RENDERS__ ?? {}),
      }));
    const opened = await counted();
    const main = page.locator("main");
    // The same steps each time: the permission denied, then the question
    // answered, each in the chat, each left to settle.
    await main.getByRole("button", { name: "Deny", exact: true }).click();
    await expect(main.getByText("Run the release script")).toHaveCount(0);
    await page.waitForTimeout(1500);
    const denied = await counted();
    await main.getByRole("button", { name: "Beta", exact: true }).click();
    await main.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      main.getByText("Should the Tidepool page say preview or beta?"),
    ).toHaveCount(0);
    await page.waitForTimeout(1500);
    runs.push({ answered: await counted(), denied, opened });
    expect(errors).toEqual([]);
    await context.close();
  }
  if (RENDERS !== "after") {
    keepBase("renders-before", runs);
    return;
  }
  measure("renders-after", runs);
  const before = readBase<typeof runs>("renders-before");
  // Counted from the chat open to both answers settled (WP-69 round 2): what
  // the app does before the chat opens follows the order its first reads
  // answer in, and moves the total by 11 on either build (12102 or 12113,
  // the release line's own build 5 times in 9 at the higher). From the open
  // on, the steps are the same each run, so this is the chat's own count.
  const middle = (all: typeof runs, key: string) =>
    [
      ...all.map((each) => (each.answered[key] ?? 0) - (each.opened[key] ?? 0)),
    ].sort((a, b) => a - b)[1] ?? 0;
  // Every component that rendered, those in the chat, and the commits in
  // which anything rendered. A commit in which nothing rendered is counted
  // and kept, not compared: how many there are follows the timers.
  for (const key of ["renders", "inside", "working"])
    expect
      .soft(middle(runs, key), `${key}: the middle of three, after`)
      .toBeLessThanOrEqual(middle(before, key));
});

test("WP-69: with Home's switch on, the chat renders no more often than before", async ({
  browser,
}) => {
  test.skip(!RENDERS, "A measure, run on its own against two builds.");
  type Counts = Record<string, number>;
  const runs: Array<Record<"answered" | "denied" | "opened", Counts>> = [];
  for (let run = 0; run < 3; run += 1) {
    const { context, errors, page } = await bootOff(
      browser,
      `/channels/${GENERAL}`,
      async (page) => {
        await expect(
          page.getByTestId("conversation-activity-shelf"),
        ).toBeVisible();
        await composerSettled(page);
      },
      { count: true, on: true, waiting: ASKED_IN_GENERAL },
    );
    const counted = () =>
      page.evaluate(() => ({
        ...((window as Window & { __RENDERS__?: Record<string, number> })
          .__RENDERS__ ?? {}),
      }));
    const opened = await counted();
    const main = page.locator("main");
    // The same steps as with it off, and the pointer moving over the chat
    // between them, as a person's does.
    for (let step = 0; step < 20; step += 1)
      await page.mouse.move(500 + step * 7, 300 + step * 3);
    await main.getByRole("button", { name: "Deny", exact: true }).click();
    await expect(main.getByText("Run the release script")).toHaveCount(0);
    await page.waitForTimeout(1500);
    const denied = await counted();
    await main.getByRole("button", { name: "Beta", exact: true }).click();
    await main.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      main.getByText("Should the Tidepool page say preview or beta?"),
    ).toHaveCount(0);
    await page.waitForTimeout(1500);
    runs.push({ answered: await counted(), denied, opened });
    expect(errors).toEqual([]);
    await context.close();
  }
  if (RENDERS !== "after") {
    keepBase("renders-on-before", runs);
    return;
  }
  measure("renders-on-after", runs);
  const before = readBase<typeof runs>("renders-on-before");
  // What the steps cost, the pointer moving included: from the chat drawn to
  // both answered. The totals are kept beside them (renders-on-*.json); a
  // component drawn once as the app starts is counted there, not here.
  const middle = (all: typeof runs, key: string) =>
    [
      ...all.map((each) => (each.answered[key] ?? 0) - (each.opened[key] ?? 0)),
    ].sort((a, b) => a - b)[1] ?? 0;
  for (const key of ["renders", "inside", "working"])
    expect
      .soft(middle(runs, key), `${key}: the middle of three, after`)
      .toBeLessThanOrEqual(middle(before, key));
});

test("WP-69: with the switch off nothing of it runs: every listener on the window and the document is the release line's on Home's page and in a chat, but the differences named here, Try again is never sent, and nothing is written", async ({
  browser,
}) => {
  const context = await browser.newContext({
    colorScheme: "dark",
    viewport: { width: 1280, height: 800 },
  });
  await context.clock.install({ time: CLOCK });
  const page = await context.newPage();
  // Every listener on the window or the document, of every kind: how many
  // are held at the end. How many were ever added
  // follows the timing of effects, so it is kept but not compared. And every
  // time Home's Try again for permissions is sent, on anything.
  await page.addInitScript((readAgain: string) => {
    const added: Record<string, number> = {};
    // Held: each listener once per kind and capture, as the browser keeps
    // them; a removal of one never added changes nothing, and one added
    // `once` is not held (it goes when it is heard).
    const listening = new Map<string, Map<unknown, Set<boolean>>>();
    const sent: Record<string, number> = { [readAgain]: 0 };
    const heldNow = () =>
      Object.fromEntries(
        [...listening].map(([key, listeners]) => [
          key,
          [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
        ]),
      );
    Object.assign(window, {
      __ADDED__: added,
      __HELD__: heldNow,
      __SENT__: sent,
    });
    const name = (target: EventTarget, type: string) =>
      target === window
        ? `window ${type}`
        : target === document
          ? `document ${type}`
          : null;
    const capture = (options: unknown) =>
      typeof options === "boolean"
        ? options
        : Boolean((options as { capture?: boolean } | undefined)?.capture);
    const forget = (key: string, listener: unknown, captured: boolean) => {
      listening.get(key)?.get(listener)?.delete(captured);
    };
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    const dispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.addEventListener = function (
      this: EventTarget,
      type: string,
      listener: unknown,
      options?: unknown,
    ) {
      const key = name(this, type);
      if (key && listener) {
        added[key] = (added[key] ?? 0) + 1;
        const settings = (typeof options === "object" ? options : {}) as {
          once?: boolean;
          signal?: AbortSignal;
        };
        if (!settings?.once && !settings?.signal?.aborted) {
          const captured = capture(options);
          const listeners = listening.get(key) ?? new Map();
          listening.set(key, listeners);
          const set = listeners.get(listener) ?? new Set<boolean>();
          listeners.set(listener, set);
          set.add(captured);
          settings?.signal?.addEventListener("abort", () =>
            forget(key, listener, captured),
          );
        }
      }
      return (add as (...all: unknown[]) => void).call(
        this,
        type,
        listener,
        options,
      );
    } as typeof EventTarget.prototype.addEventListener;
    EventTarget.prototype.removeEventListener = function (
      this: EventTarget,
      type: string,
      listener: unknown,
      options?: unknown,
    ) {
      const key = name(this, type);
      if (key) forget(key, listener, capture(options));
      return (remove as (...all: unknown[]) => void).call(
        this,
        type,
        listener,
        options,
      );
    } as typeof EventTarget.prototype.removeEventListener;
    EventTarget.prototype.dispatchEvent = function (
      this: EventTarget,
      event: Event,
    ) {
      if (event.type === readAgain) sent[readAgain] += 1;
      return dispatch.call(this, event);
    };
  }, READ_AGAIN);
  await installMockBridge(page, {
    managedAgents: AGENTS.map((agent) => ({ ...agent })),
    ...WAITING,
  });
  await page.addInitScript(
    ({ fixture, key }) => {
      const overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      overrides["shell-frame"] = true;
      delete overrides["home-base"];
      localStorage.setItem(key, JSON.stringify(overrides));
      (
        window as Window & { __BUZZ_E2E_HARNESS_DASHBOARD__?: unknown }
      ).__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
    },
    { fixture: harness(), key: FEATURE_OVERRIDES_STORAGE_KEY },
  );
  await page.goto("/#/dashboard");
  await expect(page.getByTestId("home-dashboard")).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForTimeout(1500);
  const counts = () =>
    page.evaluate(() => {
      const mine = window as Window & {
        __ADDED__?: Record<string, number>;
        __HELD__?: () => Record<string, number>;
        __SENT__?: Record<string, number>;
      };
      return {
        added: { ...mine.__ADDED__ },
        held: mine.__HELD__?.() ?? {},
        kept: Object.keys(localStorage).filter((key) =>
          key.startsWith("polyphonic-home-away"),
        ),
        sent: { ...mine.__SENT__ },
      };
    });
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await page.waitForTimeout(1500);
  await idle(page, 12);
  const inChat = await counts();
  await input(page);
  await goTo(page, "/dashboard");
  await page.waitForTimeout(1500);
  const seen = await counts();
  await context.close();
  // Every kind held at each place, Home's page (after a chat and back) and
  // the chat; a kind none of are held is left out, as one never added is.
  const of = (counts: Held) =>
    Object.fromEntries(
      Object.entries(counts)
        .filter(([, count]) => count !== 0)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  const ours = { chat: of(inChat.held), home: of(seen.held) };
  // Recording them again: see RELEASE_ANSWERS; this record's `value` goes
  // in that file under `listeners`.
  if (BASE_PHASE) {
    keepBase("switch-off-listeners-base", ours);
    return;
  }
  const release = releaseAnswers().listeners;
  if (!release?.home || !release.chat)
    throw new Error(
      `The release's listeners are missing from home-base-real.answers-${RELEASE}.json.`,
    );
  // The only differences from the release, each by name, count and reason.
  // WP-82: the waiting-card notifications (AppShell.tsx:531,
  // features/notifications/useWaitingCardNotifications.ts:54-55) hold their
  // own questions reader and permissions reader, on every page. The
  // questions reader adds one "focus", one MANAGED_INPUT_REFRESH_EVENT and
  // one document "visibilitychange" (features/capabilities/
  // useManagedInputs.ts:54-56); the permissions reader adds one Try again
  // listener (features/agents/useManagedPermissions.ts:92). Traced by
  // listener stacks and a walk of the mounted components, on Home and in a
  // chat.
  const waitingCards = (place: Record<string, number>) => ({
    "document visibilitychange": (place["document visibilitychange"] ?? 0) + 1,
    "window focus": (place["window focus"] ?? 0) + 1,
    [`window ${MANAGED_INPUT_REFRESH_EVENT}`]:
      (place[`window ${MANAGED_INPUT_REFRESH_EVENT}`] ?? 0) + 1,
  });
  const expected = {
    // HomeDashboard.tsx reads Home's switch (useHomeBaseEnabled), and the
    // feature store's subscribe (shared/features/useFeatureEnabled.ts) holds
    // one window "storage" listener per reader. It goes when Home's page
    // goes, so a chat holds the release's.
    home: {
      ...release.home,
      ...waitingCards(release.home),
      "window storage": (release.home["window storage"] ?? 0) + 1,
      // Four readers of WP-68 round 3 (below), and WP-82's fifth.
      [`window ${READ_AGAIN}`]: 5,
    },
    // Each reader of the permissions list waits for Home's Try again
    // (features/agents/useManagedPermissions.ts, WP-68 round 3): four
    // readers, on Home's page and in a chat, none on the release, and
    // WP-82's fifth. They do nothing unless the event is sent, and with the
    // switch absent it is never sent (below).
    chat: {
      ...release.chat,
      ...waitingCards(release.chat),
      [`window ${READ_AGAIN}`]: 5,
      // WP-76: a chat's hand-off rows (features/capabilities/ui/
      // RuntimeTaskHandoffRows.tsx:131-132) hold one "storage" and one
      // notices-changed listener.
      [`window ${NOTICES_CHANGED_EVENT}`]:
        (release.chat[`window ${NOTICES_CHANGED_EVENT}`] ?? 0) + 1,
      // The join's design corrections (ef619c847): a chat's own-task line
      // reads the shell frame (useShellFrameEnabled; since WP-80 in
      // features/capabilities/ui/RuntimeTaskOwnLine.tsx:50), which holds
      // one classic-layout listener and its "storage" listener
      // (shared/features/classicLayout.ts:37-38) and the feature store's
      // "storage" listener (shared/features/useFeatureEnabled.ts:21).
      [`window ${CLASSIC_LAYOUT_EVENT}`]:
        (release.chat[`window ${CLASSIC_LAYOUT_EVENT}`] ?? 0) + 1,
      // Hand-off rows 1, the classic layout 1, the feature store 1.
      "window storage": (release.chat["window storage"] ?? 0) + 3,
    },
  };
  const differs = (place: "chat" | "home") =>
    [
      ...new Set([
        ...Object.keys(ours[place]),
        ...Object.keys(release[place] ?? {}),
      ]),
    ]
      .filter((kind) => ours[place][kind] !== release[place]?.[kind])
      .map((kind) => ({
        kind,
        ours: ours[place][kind] ?? 0,
        release: release[place]?.[kind] ?? 0,
      }));
  measure("switch-off-listeners", {
    added: { chat: of(inChat.added), home: of(seen.added) },
    compared: {
      chat: Object.keys(ours.chat).length,
      home: Object.keys(ours.home).length,
    },
    differs: { chat: differs("chat"), home: differs("home") },
    kept: [...inChat.kept, ...seen.kept],
    ours,
    release,
    sent: seen.sent,
  });
  expect(inChat.kept).toEqual([]);
  expect(seen.kept).toEqual([]);
  expect(ours.home).toEqual(of(expected.home));
  expect(ours.chat).toEqual(of(expected.chat));
  // With the switch absent, Home's Try again is never sent.
  expect(seen.sent[READ_AGAIN]).toBe(0);
});

/** The event Home's Try again sends to every reader of the permissions
 *  list (features/agents/useManagedPermissions.ts). */
const READ_AGAIN = "luca:managed-permissions-read-again";

/** The event that asks the questions list to be read again
 *  (shared/api/managedInputs.ts, MANAGED_INPUT_REFRESH_EVENT). */
const MANAGED_INPUT_REFRESH_EVENT = "luca:managed-input-refresh";

/** The event that says a task notice was seen or dismissed
 *  (features/capabilities/ui/RuntimeTaskHandoffRows.tsx, NOTICES_CHANGED). */
const NOTICES_CHANGED_EVENT = "polyphonic:runtime-task-notices-changed";

/** The event that says the classic layout was switched
 *  (shared/features/classicLayout.ts, CHANGED_EVENT). */
const CLASSIC_LAYOUT_EVENT = "polyphonic:classic-layout-changed";

/** Run once against a build of the release with HOME_BASE_PHASE=base and
 *  HOME_BASE_COMMIT naming it (it keeps what it sees, with that commit), then
 *  against this build, which compares, and fails when the base is missing or
 *  was kept from another build. */
const BASE_PHASE = process.env.HOME_BASE_PHASE === "base";

/** The app with Home's switch off, as the release line has it (the shell's
 *  frame on, no `home-base` override), the same records seeded (or those
 *  given), at one place; some lists answered as `lists` says, and its
 *  renders counted when asked. */
async function bootOff(
  browser: Browser,
  hash: string,
  ready: (page: Page) => Promise<void>,
  {
    count = false,
    lists,
    on = false,
    scale = 2,
    size = { width: 1280, height: 800 },
    waiting = WAITING,
  }: {
    count?: boolean;
    lists?: Lists;
    /** Home's switch on (WP-69: the chat's renders with it on). */
    on?: boolean;
    /** Pixels to a point (2 unless given; WP-70). */
    scale?: number;
    /** The window, if not 1280 by 800 (WP-70). */
    size?: { width: number; height: number };
    waiting?: object;
  } = {},
) {
  const context = await browser.newContext({
    colorScheme: "dark",
    deviceScaleFactor: scale,
    reducedMotion: "reduce",
    viewport: size,
  });
  await context.clock.install({ time: CLOCK });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  if (lists) await controlLists(page, lists);
  if (count) await countRenders(page);
  await installMockBridge(page, {
    managedAgents: AGENTS.map((agent) => ({ ...agent })),
    ...waiting,
  });
  await page.addInitScript(
    ({ fixture, key, on }) => {
      const overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      overrides["shell-frame"] = true;
      if (on) overrides["home-base"] = true;
      else delete overrides["home-base"];
      localStorage.setItem(key, JSON.stringify(overrides));
      localStorage.setItem("buzz-theme", "vitesse-black");
      localStorage.setItem("buzz-follow-system", "false");
      (
        window as Window & { __BUZZ_E2E_HARNESS_DASHBOARD__?: unknown }
      ).__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
    },
    { fixture: harness(), key: FEATURE_OVERRIDES_STORAGE_KEY, on },
  );
  await expect(async () => {
    await page.goto(`/#${hash}`);
    await ready(page);
  }).toPass({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(800);
  await waitForAnimations(page);
  return { context, errors, page };
}

/** The controls under a message bar arrive a moment after the bar itself. */
async function composerSettled(page: Page) {
  await expect(page.getByTestId("conversation-access-picker")).toBeVisible();
  await expect(page.getByTestId("conversation-effort-picker")).toBeVisible();
}

/** The permission request and the question both asked in #general. */
const ASKED_IN_GENERAL = {
  ...WAITING,
  managedInputs: WAITING.managedInputs.map((input) => ({
    ...input,
    channelName: "general",
  })),
};
const PERMISSIONS_FAIL: Lists = { fail: ["list_pending_managed_permissions"] };

/** A chat's day label, in its list and floating over it. Which of the two
 *  shows, and where, follows timing, and the release line's own build draws
 *  it both ways, so the pictures of a chat leave it out (WP-68 round 4). It
 *  is hidden for the picture, not masked: a mask is drawn where the label
 *  is, and where it is is what differs. Its words are still in the text,
 *  which is compared as before. */
const DAY_LABEL =
  "[data-testid='message-timeline-day-divider'] > .luca-day-label, [data-testid='message-timeline-stuck-day'] > .luca-day-label";

test("switch off: the rail, a chat with its task card, Home and Needs you are the release line's", async ({
  browser,
}) => {
  // The rail alone: Luca's empty chat beside it greets with a slow fade.
  const rail = {
    hash: "/",
    part: "[data-shell-rail]",
    ready: async (page: Page) => {
      await expect(page.locator("[data-shell-rail]")).toBeVisible();
      await composerSettled(page);
    },
    shoot: async (page: Page) => page.locator("[data-shell-rail]"),
  };
  const chat = {
    hash: `/channels/${GENERAL}`,
    part: "main",
    ready: async (page: Page) => {
      await expect(
        page.getByTestId("conversation-activity-shelf"),
      ).toBeVisible();
      await composerSettled(page);
    },
    floatingDay: "Today",
    hide: DAY_LABEL,
  };
  const needsYou = {
    hash: "/needs-you",
    part: "[data-testid='needs-you-card']",
    ready: (page: Page) =>
      expect(page.getByTestId("needs-you-card")).toBeVisible(),
  };
  const views: Array<{
    name: string;
    hash: string;
    part: string;
    ready: (page: Page) => Promise<void>;
    shoot?: (page: Page) => Promise<Locator>;
    floatingDay?: string;
    /** What its picture leaves out (WP-68 round 4). */
    hide?: string;
    lists?: Lists;
    waiting?: object;
  }> = [
    { ...rail, name: "rail" },
    { ...chat, name: "chat-task-card" },
    {
      // The card alone, its running task's Stop brought into view.
      ...chat,
      floatingDay: undefined,
      hide: undefined,
      name: "task-card",
      part: "[data-testid='conversation-activity-shelf']",
      shoot: async (page: Page) => {
        const card = page.getByTestId("conversation-activity-shelf");
        await card
          .getByRole("button", { name: /^Stop/ })
          .first()
          .scrollIntoViewIfNeeded();
        await waitForAnimations(page);
        return card;
      },
    },
    {
      name: "home",
      hash: "/dashboard",
      part: "[data-testid='home-dashboard']",
      ready: (page: Page) =>
        expect(page.getByTestId("home-dashboard")).toBeVisible(),
    },
    { ...needsYou, name: "needs-you" },
    // WP-68: a chat with a permission request and a question in it.
    { ...chat, name: "chat-asks", waiting: ASKED_IN_GENERAL },
    // WP-68: what a person sees today when the permissions list cannot be
    // read: in Needs you, on the rail, in the chat it was asked in, and in
    // Needs you when it was the only thing waiting.
    { ...needsYou, lists: PERMISSIONS_FAIL, name: "needs-you-no-permissions" },
    { ...rail, lists: PERMISSIONS_FAIL, name: "rail-no-permissions" },
    { ...chat, lists: PERMISSIONS_FAIL, name: "chat-no-permissions" },
    {
      ...needsYou,
      lists: PERMISSIONS_FAIL,
      name: "needs-you-only-a-permission",
      waiting: { managedPermissions: WAITING.managedPermissions },
    },
  ];
  const seen: Record<
    string,
    { floating?: boolean; picture: string; text: string }
  > = {};
  for (const view of views) {
    const { context, errors, page } = await bootOff(
      browser,
      view.hash,
      view.ready,
      { lists: view.lists, waiting: view.waiting },
    );
    await expect(page.getByTestId("home-base")).toHaveCount(0);
    // Moving marks (each agent's dendrite) are masked: they grow afresh.
    const mask = [];
    for (const canvas of await page.locator("canvas").all()) {
      const box = await canvas.boundingBox();
      if (box && box.width < 200 && box.height < 200) mask.push(canvas);
    }
    const file = path.join(
      PROOF,
      `switch-off-${view.name}-${BASE_PHASE ? "base" : "ours"}.png`,
    );
    mkdirSync(PROOF, { recursive: true });
    // Which way the chat drew its day label this time, kept with the record.
    const floating = view.hide
      ? await page.evaluate(() =>
          Boolean(
            document.querySelector(
              "[data-testid='message-timeline-stuck-day'][data-shown]",
            ),
          ),
        )
      : undefined;
    const options = {
      animations: "disabled" as const,
      caret: "hide" as const,
      mask,
      path: file,
      ...(view.hide
        ? { style: `${view.hide} { visibility: hidden !important; }` }
        : {}),
    };
    if (view.shoot) await (await view.shoot(page)).screenshot(options);
    else await page.screenshot(options);
    seen[view.name] = {
      ...(floating === undefined ? {} : { floating }),
      picture: sha(file),
      text: await page
        .locator(view.part)
        .first()
        .evaluate((el) => (el as HTMLElement).innerText),
    };
    expect(errors, view.name).toEqual([]);
    await context.close();
  }
  if (BASE_PHASE) {
    keepBase("switch-off-base", seen);
    return;
  }
  const base = readBase<typeof seen>("switch-off-base");
  // A chat draws its day label in the list or floating over it, by timing,
  // and the release line's build does both: that label's place in the text
  // is set aside (its count is kept), and so are the blank lines around it.
  const textOf = (name: string, text: string | undefined) => {
    const day = views.find((view) => view.name === name)?.floatingDay;
    if (text === undefined || !day) return text;
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    const days = lines.filter((line) => line === day).length;
    return [`${day} ×${days}`, ...lines.filter((line) => line !== day)].join(
      "\n",
    );
  };
  const result = Object.fromEntries(
    views.map(({ name }) => [
      name,
      {
        picture: seen[name]?.picture === base[name]?.picture,
        text: textOf(name, seen[name]?.text) === textOf(name, base[name]?.text),
        compared: Boolean(base[name]),
      },
    ]),
  );
  measure("switch-off", { result, seen });
  for (const { name } of views) {
    expect(base[name], `${name} was kept from the release`).toBeTruthy();
    expect
      .soft(textOf(name, seen[name]?.text), `${name} text`)
      .toBe(textOf(name, base[name]?.text));
    expect
      .soft(seen[name]?.picture, `${name} picture`)
      .toBe(base[name]?.picture);
  }
});

/** Kept from a build of the release with HOME_BASE_PHASE=base, then compared
 *  on this one (WP-69 round 4: the signed record's key moved into the hook's
 *  own file). */
test("switch off: All activity, its words and its picture, as before the round", async ({
  browser,
}) => {
  const { context, errors, page } = await bootOff(browser, "/", (page) =>
    expect(page.locator("[data-shell-rail]")).toBeVisible(),
  );
  await expect(page.getByTestId("home-base")).toHaveCount(0);
  await signWork(
    page,
    WREN,
    KIND_GIT_ISSUE,
    "The Tidepool page needs a preview badge",
    "design",
  );
  // A minute apart: two signed in one second are ordered by their ids,
  // which are new each run.
  await idle(page, 1);
  await signWork(
    page,
    ATLAS,
    KIND_GIT_PULL_REQUEST,
    "Smaller images for the landing page",
    "engineering",
  );
  await goTo(page, "/pulse");
  const card = page.getByTestId("all-activity-card");
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(
    card.getByText("Smaller images for the landing page"),
  ).toBeVisible({ timeout: 15_000 });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(800);
  await waitForAnimations(page);
  const mask = [];
  for (const canvas of await page.locator("canvas").all()) {
    const box = await canvas.boundingBox();
    if (box && box.width < 200 && box.height < 200) mask.push(canvas);
  }
  const file = path.join(
    PROOF,
    `all-activity-off-${BASE_PHASE ? "base" : "ours"}.png`,
  );
  mkdirSync(PROOF, { recursive: true });
  await card.screenshot({
    animations: "disabled",
    caret: "hide",
    mask,
    path: file,
  });
  const seen = {
    labels: await card
      .getByRole("button")
      .evaluateAll((buttons) =>
        buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent),
      ),
    picture: sha(file),
    text: await card.evaluate((el) => (el as HTMLElement).innerText),
  };
  expect(errors).toEqual([]);
  await context.close();
  if (BASE_PHASE) {
    keepBase("all-activity-off-base", seen);
    return;
  }
  const base = readBase<typeof seen>("all-activity-off-base");
  measure("all-activity-off", {
    labels: JSON.stringify(seen.labels) === JSON.stringify(base.labels),
    picture: seen.picture === base.picture,
    text: seen.text === base.text,
  });
  expect(seen.text).toBe(base.text);
  expect(seen.labels).toEqual(base.labels);
  expect(seen.picture).toBe(base.picture);
});

/** WP-68 round 3: the count Home's sentence gives, or null while it gives
 *  none. */
const COUNT_WORDS =
  "Nothing One Two Three Four Five Six Seven Eight Nine Ten".split(" ");
const homeCount = (page: Page) =>
  page.evaluate((words) => {
    const text =
      document.querySelector(".pf-home-base-sentence")?.textContent ?? "";
    const word = /^(\w+) (?:things are|thing is|is) waiting on you\./.exec(
      text,
    )?.[1];
    const index = word ? words.indexOf(word) : -1;
    return index < 0 ? null : index;
  }, COUNT_WORDS);

/** The number the rail's Needs you row shows (none is nothing). */
const railCount = (page: Page) =>
  page.evaluate(() => {
    const note = document.querySelector(
      "[data-testid='rail-needs-you-count']",
    )?.textContent;
    return note ? Number(note) : 0;
  });

/** Needs you's rows, opened from the rail as a person would. */
async function needsYouRows(page: Page) {
  await page.getByTestId("rail-needs-you").getByRole("button").first().click();
  await expect(page.getByTestId("needs-you-card")).toBeVisible();
  await page.waitForTimeout(1000);
  return page.evaluate(
    () =>
      [...document.querySelectorAll("[data-testid^='needs-you-']")].filter(
        (each) =>
          /^needs-you-(permission|question|proposal|project|exchange):/.test(
            each.getAttribute("data-testid") ?? "",
          ),
      ).length,
  );
}

/** Reads `read` until it gives `want`, or for `ms`: what it gave last, and
 *  after how long. */
async function until<T>(
  page: Page,
  read: () => Promise<T>,
  want: T,
  ms = 5000,
) {
  const began = Date.now();
  for (;;) {
    const got = await read();
    const after = Date.now() - began;
    if (JSON.stringify(got) === JSON.stringify(want) || after > ms)
      return { after, got };
    await page.waitForTimeout(100);
  }
}

/** Waiting on you's line saying a list of it failed. */
const waitingLine = (page: Page) =>
  page
    .getByRole("region", { name: "Waiting on you" })
    .locator(".pf-home-base-failed");

/** What waits on you, as Home and the rail count it. */
const counted = async (page: Page) => ({
  home: await homeCount(page),
  rail: await railCount(page),
});

test("WP-68 round 3: a Try again on Home reads the list again for every reader, so Home, the rail and Needs you agree, for each of the five lists", async ({
  browser,
}) => {
  const seen: Record<string, unknown> = {};
  for (const [list, command] of Object.entries(LISTS) as [ListName, string][]) {
    const { context, errors, page } = await boot(browser, { fail: [command] });
    await settle(page);
    const line = waitingLine(page);
    await expect(line, list).toBeVisible();
    const before = await counted(page);
    // The list can be read now; Home's Try again reads it.
    await answerNow(page, [command]);
    await line.getByRole("button", { name: "Try again" }).click();
    await expect(line, list).toHaveCount(0, { timeout: 15_000 });
    // Every reader read it again: Home and the rail agree within the time a
    // read takes.
    const after = await until(page, () => counted(page), { home: 6, rail: 6 });
    const needsYou = await needsYouRows(page);
    seen[list] = { after, before, needsYou };
    expect.soft(after.got, list).toEqual({ home: 6, rail: 6 });
    expect.soft(needsYou, `${list}: Needs you's rows`).toBe(6);
    expect(errors, list).toEqual([]);
    await context.close();
  }
  measure("reread-for-everyone", seen);
});

test("WP-68 round 3: an answer while Home reads a list again: Home and the rail end on one number", async ({
  browser,
}) => {
  const waiting = (page: Page) =>
    page.getByRole("region", { name: "Waiting on you" });
  const cases = [
    {
      // The finding: Home 5, the rail 3.
      answer: (page: Page) =>
        waiting(page)
          .getByRole("button", { name: "Deny", exact: true })
          .click(),
      name: "the questions read again, the permission denied meanwhile",
      reading: LISTS.questions,
    },
    {
      answer: async (page: Page) => {
        await waiting(page)
          .getByRole("button", { name: "Preview", exact: true })
          .click();
        await waiting(page)
          .getByRole("button", { name: "Send", exact: true })
          .click();
      },
      name: "the permissions read again, the question answered meanwhile",
      reading: LISTS.permissions,
    },
  ];
  const seen: Record<string, unknown> = {};
  for (const each of cases) {
    const { context, errors, page } = await boot(browser, {
      fail: [each.reading],
    });
    await settle(page);
    const line = waitingLine(page);
    await expect(line, each.name).toBeVisible();
    // The list can be read now, but its reads wait until let go: the answer
    // comes while Home's Try again is under way.
    await page.evaluate((command) => {
      (
        window as Window & { __LISTS__?: { keep: (command: string) => void } }
      ).__LISTS__?.keep(command);
    }, each.reading);
    await line.getByRole("button", { name: "Try again" }).click();
    await each.answer(page);
    await page.waitForTimeout(500);
    const during = await counted(page);
    await answerNow(page, [each.reading]);
    await expect(line, each.name).toHaveCount(0, { timeout: 15_000 });
    const end = await until(page, () => counted(page), { home: 5, rail: 5 });
    seen[each.name] = { during, end };
    expect.soft(end.got, each.name).toEqual({ home: 5, rail: 5 });
    expect(errors, each.name).toEqual([]);
    await context.close();
  }
  measure("answer-during-reread", seen);
});

/** WP-68 round 3: how each reader reads the lists while nobody presses Try
 *  again. Run with HOME_BASE_READS=before against a build of the release
 *  (HOME_BASE_COMMIT naming it), then with HOME_BASE_READS=after against this
 *  one, which compares and fails without that base. */
const READS = process.env.HOME_BASE_READS;

/** The reads of the lists of asks and of tasks, by command, as the mock
 *  logged them. */
const readsOf = (page: Page) =>
  page.evaluate(
    (names) => {
      const log =
        (
          window as Window & {
            __BUZZ_E2E_COMMAND_LOG__?: Array<{ command: string }>;
          }
        ).__BUZZ_E2E_COMMAND_LOG__ ?? [];
      return Object.fromEntries(
        names.map((name) => [
          name,
          log.filter((each) => each.command === name).length,
        ]),
      );
    },
    [...Object.values(LISTS), "list_all_runtime_tasks"],
  );

/** A new permission request, in a conversation and from a resident, as the
 *  host announces one: it joins the mock's list, then the event goes out. */
const askPermission = (page: Page, seed: ReturnType<typeof permission>) =>
  page.evaluate((seed) => {
    const w = window as Window & {
      __BUZZ_E2E__?: { mock?: { managedPermissions?: unknown[] } };
      __BUZZ_E2E_EMIT_TAURI_EVENT__?: (event: string, payload: unknown) => void;
    };
    const mock = w.__BUZZ_E2E__?.mock;
    if (mock)
      mock.managedPermissions = [...(mock.managedPermissions ?? []), seed];
    w.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-permission-pending", {
      pendingId: seed.pendingId,
    });
  }, seed);

/** Goes to a place in the app as a link inside it would. */
const goInside = (page: Page, hash: string) =>
  page.evaluate((hash) => {
    window.location.hash = hash;
  }, hash);

test("WP-68 round 3: while nobody presses Try again, every reader reads as often as before and shows the same", async ({
  browser,
}) => {
  test.skip(!READS, "A measure, run on its own against two builds.");
  const runs: Array<Record<string, unknown>> = [];
  for (let run = 0; run < 2; run += 1) {
    const { context, errors, page } = await boot(browser);
    await settle(page);
    const steps: Record<string, unknown> = {};
    const note = async (step: string) => {
      await page.waitForTimeout(1500);
      steps[step] = { ...(await counted(page)), reads: await readsOf(page) };
    };
    await note("home");
    // A new ask comes, two are answered on Home, then the asks are seen in a
    // chat, the mini chat and Needs you.
    await askPermission(page, {
      ...permission("permission-later", "Open the staging build"),
    });
    await note("a permission came");
    const waiting = page.getByRole("region", { name: "Waiting on you" });
    await waiting.getByRole("button", { name: "Preview", exact: true }).click();
    await waiting.getByRole("button", { name: "Send", exact: true }).click();
    await note("the question answered");
    await waiting
      .getByRole("button", { name: "Deny", exact: true })
      .first()
      .click();
    await note("a permission denied");
    await goInside(page, `#/channels/${GENERAL}`);
    await expect(page.getByTestId("conversation-activity-shelf")).toBeVisible();
    await note("a chat");
    steps.chatCards = await page
      .locator("main")
      .getByRole("button", { name: "Deny", exact: true })
      .count();
    await page.getByTestId("quickchat-launcher").click();
    await note("the mini chat");
    steps.needsYou = await needsYouRows(page);
    await note("Needs you");
    runs.push(steps);
    expect(errors).toEqual([]);
    await context.close();
  }
  if (READS !== "after") {
    keepBase("reads-before", runs);
    return;
  }
  measure("reads-after", runs);
  expect(runs).toEqual(readBase<typeof runs>("reads-before"));
});

/** The commands an answer sent: every one the mock logged from `from` on,
 *  but the reads. */
const sentFrom = (page: Page, from: number) =>
  page.evaluate(
    (from) =>
      (
        (
          window as Window & {
            __BUZZ_E2E_COMMAND_LOG__?: Array<{
              command: string;
              payload: unknown;
            }>;
          }
        ).__BUZZ_E2E_COMMAND_LOG__ ?? []
      )
        .slice(from)
        .filter((each) => !/^(list_|get_|plugin:)/.test(each.command)),
    from,
  );
const logLength = (page: Page) =>
  page.evaluate(
    () =>
      (window as Window & { __BUZZ_E2E_COMMAND_LOG__?: unknown[] })
        .__BUZZ_E2E_COMMAND_LOG__?.length ?? 0,
  );

/** The mini chat's conversation and the resident it talks with, once it has
 *  one, as it keeps them: the one picked, else its companion's. */
const miniChatRoom = (page: Page) =>
  page.evaluate(() => {
    type Rooms = Record<string, { channelId?: unknown } | undefined>;
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index) ?? "";
      if (!key.startsWith("luca:quickchat:v1:")) continue;
      const state = JSON.parse(localStorage.getItem(key) ?? "{}") as {
        companionRooms?: Rooms;
        rooms?: Rooms;
        selectedPubkey?: unknown;
      };
      const picked =
        typeof state.selectedPubkey === "string"
          ? ([
              state.selectedPubkey,
              state.rooms?.[state.selectedPubkey],
            ] as const)
          : Object.entries(state.companionRooms ?? {})[0];
      const channelId = picked?.[1]?.channelId;
      if (picked && typeof channelId === "string")
        return { channelId, pubkey: picked[0] };
    }
    return null;
  });

/** What the release line's build sent for the answers below, and the
 *  listeners it holds on Home's page and in a chat (`listeners`, WP-70),
 *  kept beside this spec and named for the commit they came from (WP-68
 *  round 4), so neither test needs anything saved before it runs. When the
 *  release line moves, record them again: run both tests with
 *  HOME_BASE_PHASE=base and HOME_BASE_COMMIT against the new line's build,
 *  put the `value` of each record they keep (proof/answers-base.json,
 *  proof/switch-off-listeners-base.json) in this file, change RELEASE, and
 *  name the file for the new commit. */
const RELEASE_ANSWERS = new URL(
  `./home-base-real.answers-${RELEASE}.json`,
  import.meta.url,
);

type Held = Record<string, number>;

/** The release's answers file; reading it fails when it is missing. */
function releaseAnswers() {
  return JSON.parse(readFileSync(RELEASE_ANSWERS, "utf8")) as Record<
    string,
    unknown
  > & { listeners?: { chat?: Held; home?: Held } };
}

test("switch off: an answer from Needs you, a chat's cards and the mini chat sends the release line's commands", async ({
  browser,
}) => {
  const answerBoth = async (page: Page, within: Locator) => {
    const from = await logLength(page);
    await within.getByRole("button", { name: "Deny", exact: true }).click();
    await expect(within.getByText("Run the release script")).toHaveCount(0);
    await within.getByRole("button", { name: "Beta", exact: true }).click();
    await within.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      within.getByText("Should the Tidepool page say preview or beta?"),
    ).toHaveCount(0);
    await page.waitForTimeout(1000);
    return sentFrom(page, from);
  };
  const seen: Record<string, unknown> = {};
  {
    const { context, errors, page } = await bootOff(
      browser,
      "/needs-you",
      (page) => expect(page.getByTestId("needs-you-card")).toBeVisible(),
    );
    seen["needs-you"] = await answerBoth(
      page,
      page.getByTestId("needs-you-card"),
    );
    expect(errors, "needs-you").toEqual([]);
    await context.close();
  }
  {
    const { context, errors, page } = await bootOff(
      browser,
      `/channels/${GENERAL}`,
      async (page) => {
        await expect(
          page.getByTestId("conversation-activity-shelf"),
        ).toBeVisible();
        await composerSettled(page);
      },
      { waiting: ASKED_IN_GENERAL },
    );
    seen.chat = await answerBoth(page, page.locator("main"));
    expect(errors, "chat").toEqual([]);
    await context.close();
  }
  {
    // The mini chat holds the permissions asked in its own conversation, by
    // the resident it talks with: one is asked there once it is open.
    const { context, errors, page } = await bootOff(
      browser,
      "/",
      async (page) => {
        await expect(page.locator("[data-shell-rail]")).toBeVisible();
        await composerSettled(page);
      },
    );
    await page.getByTestId("quickchat-launcher").click();
    await expect
      .poll(() => miniChatRoom(page), { timeout: 15_000 })
      .not.toBeNull();
    const room = await miniChatRoom(page);
    if (!room) throw new Error("The mini chat has no conversation.");
    const asked = permission("permission-mini", "Run the release script");
    await askPermission(page, {
      ...asked,
      request: {
        ...asked.request,
        conversation_id: room.channelId,
        resident_pubkey: room.pubkey,
      },
    });
    const mini = page.locator("[data-quickchat]");
    await expect(mini.getByText("Run the release script")).toBeVisible();
    const from = await logLength(page);
    await mini.getByRole("button", { name: "Deny", exact: true }).click();
    await expect(mini.getByText("Run the release script")).toHaveCount(0);
    await page.waitForTimeout(1000);
    seen["mini-chat"] = await sentFrom(page, from);
    expect(errors, "mini-chat").toEqual([]);
    await context.close();
  }
  // Recording them again: see RELEASE_ANSWERS.
  if (BASE_PHASE) {
    keepBase("answers-base", seen);
    return;
  }
  measure("answers", seen);
  const release = releaseAnswers();
  expect(seen).toEqual({
    chat: release.chat,
    "mini-chat": release["mini-chat"],
    "needs-you": release["needs-you"],
  });
});

/** WP-68 round 3: the second listener each of two lists of asks waits for
 *  before its first read, by event. Kept waiting, the list is not read,
 *  while its first listener already hears live asks. */
const SECOND_LISTENERS = [
  "listen luca://project-proposal-resolved",
  "listen luca://runtime-task-proposal-resolved",
];

test("WP-68 round 3: only a read answers a list: live asks before the first read, Home opened in the gap, bring Waiting on you once, after the read, with only its final words", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    never: SECOND_LISTENERS,
    start: `/channels/${GENERAL}`,
    watch: true,
  });
  // Each time a row came into Waiting on you, or went from it.
  await page.evaluate(() => {
    const changes: Array<{ at: number; change: string; key: string }> = [];
    (window as Window & { __ROWS__?: unknown }).__ROWS__ = changes;
    let was = new Set<string>();
    new MutationObserver(() => {
      const at = performance.now();
      const now = new Set(
        [
          ...document.querySelectorAll(
            "[data-testid='home-base'] .pf-home-base-asks > li",
          ),
        ].map((li) => (li as HTMLElement).dataset.askKey ?? "line"),
      );
      for (const key of now)
        if (!was.has(key)) changes.push({ at, change: "came", key });
      for (const key of was)
        if (!now.has(key)) changes.push({ at, change: "went", key });
      was = now;
    }).observe(document, { childList: true, subtree: true });
  });
  // A live project ask and a live run proposal, before either list's first
  // read: the project ask is the host's to list from now on; the proposal,
  // as in the check, is not.
  await page.evaluate(
    async ({ project }) => {
      const w = window as Window & {
        __BUZZ_E2E_EMIT_TAURI_EVENT__?: (
          event: string,
          payload: unknown,
        ) => void;
        __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: Mock;
        __BUZZ_E2E_PUSH_PROJECT_PROPOSAL__?: (seed: unknown) => void;
      };
      w.__BUZZ_E2E_PUSH_PROJECT_PROPOSAL__?.(project);
      const [listed] = ((await w.__BUZZ_E2E_INVOKE_MOCK_COMMAND__?.(
        "list_all_runtime_task_proposals",
      )) ?? []) as Array<Record<string, unknown>>;
      w.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task-proposal", {
        ...listed,
        proposalId: "proposal-live",
      });
    },
    {
      project: {
        ...WAITING.projectProposals[0],
        projectName: "Tidepool site",
        purpose: "Build the Tidepool page.",
        requestId: "project-tidepool",
      },
    },
  );
  await page.waitForTimeout(500);
  const live = await railCount(page);
  // Home opens in the gap, and is past its one second before the reads.
  await goInside(page, "#/dashboard");
  await expect(page.getByTestId("home-base")).toBeVisible();
  await page.waitForTimeout(2500);
  const released = await page.evaluate((listeners) => {
    const lists = (
      window as Window & { __LISTS__?: { answer: (command: string) => void } }
    ).__LISTS__;
    for (const listener of listeners) lists?.answer(listener);
    return performance.now();
  }, SECOND_LISTENERS);
  await expect(page.locator(".pf-home-base-sentence")).toHaveText(
    /things are waiting on you/,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(1000);
  const seen = await arrival(page);
  const rows = await page.evaluate(
    () =>
      (
        window as Window & {
          __ROWS__?: Array<{ at: number; change: string; key: string }>;
        }
      ).__ROWS__ ?? [],
  );
  measure("only-a-read-answers", {
    live,
    released,
    rows,
    sentences: seen.sentences,
    waiting: seen.waiting,
  });
  // Waiting on you came once, after the reads; the sentence had only its
  // final words; no row came and went.
  expect(seen.waiting.map((each) => each.present)).toEqual([true]);
  expect(seen.waiting[0]?.at ?? 0).toBeGreaterThanOrEqual(released);
  expect(seen.sentences.map((each) => each.text)).toEqual([
    "Seven things are waiting on you. Two tasks are in motion.",
  ]);
  expect(rows.filter((each) => each.change === "went")).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-68 round 3: a task list not answered eight seconds after Home opened is shown as failed in In motion, and its rows replace the line when it answers", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    never: ["list_all_runtime_tasks"],
  });
  // When In motion's line first showed.
  await page.evaluate(() => {
    const w = window as Window & { __MOTION_LINE__?: number };
    new MutationObserver(() => {
      if (w.__MOTION_LINE__ !== undefined) return;
      const motion = [
        ...document.querySelectorAll(
          "[data-testid='home-base'] .pf-home-base-section",
        ),
      ].find(
        (each) =>
          each.querySelector("h2")?.firstChild?.textContent === "In motion",
      );
      if (motion?.querySelector(".pf-home-base-failed"))
        w.__MOTION_LINE__ = performance.now();
    }).observe(document, { childList: true, subtree: true });
  });
  await settle(page);
  const motion = page.getByRole("region", { name: "In motion" });
  const line = motion.locator(".pf-home-base-failed");
  await expect(line).toHaveText("Your tasks could not be loaded. Try again", {
    timeout: 15_000,
  });
  const times = await page.evaluate(() => {
    const w = window as Window & {
      __HOME_SEEN__?: Record<string, number>;
      __MOTION_LINE__?: number;
    };
    return { line: w.__MOTION_LINE__ ?? 0, opened: w.__HOME_SEEN__?.page ?? 0 };
  });
  // At the eight seconds, as after a failed read: the sentence gives no
  // count of what is in motion.
  expect(times.line - times.opened).toBeGreaterThanOrEqual(7900);
  await expect(page.locator(".pf-home-base-sentence")).toHaveText(
    "Six things are waiting on you.",
  );
  // Its read answers later: its rows replace the line.
  await answerNow(page, ["list_all_runtime_tasks"]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(motion.getByText("Mapping the app")).toBeVisible();
  await expect(page.locator(".pf-home-base-sentence")).toHaveText(SENTENCE);
  measure("in-motion-eight-seconds", {
    ...times,
    after: times.line - times.opened,
  });
  expect(errors).toEqual([]);
  await context.close();
});

/* ── WP-69: while you were away ──────────────────────────────────────── */

/** A third task, Atlas's, working beside Luca's: two that can end while he
 *  is away. */
function awayFixture(): HarnessDashboardFixture {
  const fixture = harness();
  const [working] = fixture.tasks;
  fixture.tasks.splice(1, 0, {
    ...working,
    residentPubkey: ATLAS,
    runtimeFamily: "codex",
    startedAt: ago(20),
    summary: "Check the landing copy",
    taskId: "home-task-landing",
    updatedAt: ago(2),
  });
  return fixture;
}

/** He does something in Polyphonic: the pointer moves (each time to a new
 *  place, so it is a move). When it happened, on the page's clock. */
let moves = 0;
async function input(page: Page) {
  moves += 1;
  await page.mouse.move(600 + (moves % 7) * 9, 120 + (moves % 5) * 7);
  return page.evaluate(() => Date.now());
}

/** Minutes pass with nothing done: the clock jumps, and what was due runs
 *  once. */
const idle = (page: Page, minutes: number) =>
  page.clock.fastForward(minutes * 60_000);

/** One of the fixture's tasks ends, as the backend says so: in its list
 *  and in its own news. When it ended. */
const endTask = (
  page: Page,
  taskId: string,
  state: "failed" | "stopped" | "succeeded",
  /** When it ended, if not now: its record as the backend keeps it. */
  when?: number,
) =>
  page.evaluate(
    ({ state, taskId, when }) => {
      const w = window as Window & {
        __BUZZ_E2E_EMIT_TAURI_EVENT__?: (
          event: string,
          payload: unknown,
        ) => void;
        __BUZZ_E2E_HARNESS_DASHBOARD__?: HarnessDashboardFixture;
      };
      const task = w.__BUZZ_E2E_HARNESS_DASHBOARD__?.tasks.find(
        (each) => each.taskId === taskId,
      );
      if (!task) throw new Error(`No task ${taskId}.`);
      const at = new Date(when ?? Date.now()).toISOString();
      Object.assign(task, {
        completedAt: at,
        currentStep: null,
        error: state === "failed" ? "The copy check could not finish." : null,
        state,
        updatedAt: at,
      });
      w.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
        "luca://runtime-task",
        structuredClone(task),
      );
      return Date.parse(at);
    },
    { state, taskId, when },
  );

/** An agent signs something in a room: a message, unless another kind is
 *  given (a pull request, an issue, a reaction…). When, to the second, and
 *  the room's id. */
const signed = (
  page: Page,
  pubkey: string,
  content: string,
  room = "design",
  { kind = 9, tags = [] }: { kind?: number; tags?: string[][] } = {},
) =>
  page.evaluate(
    ({ content, kind, pubkey, room, tags }) => {
      const createdAt = Math.floor(Date.now() / 1000);
      const event = (
        window as Window & {
          __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: object) => {
            tags: string[][];
          };
        }
      ).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelName: room,
        content,
        createdAt,
        extraTags: tags,
        kind,
        pubkey,
      });
      return {
        at: createdAt * 1000,
        roomId: event?.tags.find((tag) => tag[0] === "h")?.[1] ?? null,
      };
    },
    { content, kind, pubkey, room, tags },
  );

/** An agent posts a message in a room. When, to the second. */
const sign = async (
  page: Page,
  pubkey: string,
  content: string,
  room = "design",
) => (await signed(page, pubkey, content, room)).at;

/** An agent signs a piece of work in a room, by its kind, its subject as
 *  its name. When, to the second. */
const signWork = async (
  page: Page,
  pubkey: string,
  kind: number,
  subject: string,
  room: string,
) =>
  (
    await signed(page, pubkey, subject, room, {
      kind,
      tags: [["subject", subject]],
    })
  ).at;

/** Goes somewhere without a click: the address changes, nothing is done. */
const goTo = (page: Page, hash: string) =>
  page.evaluate((hash) => {
    window.location.hash = hash;
  }, hash);

/** A time as Home says it, on this Mac's clock: "7:32 pm". */
const clockText = (at: number) =>
  new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
    .format(at)
    .toLowerCase();

/** Spaces as spaces: a time's own narrow space is read as one. */
const plain = (words: string) => words.replace(/\s+/g, " ").trim();

/** While you were away, as drawn: its heading, its rows, what follows them;
 *  null when it is not there. */
const awaySection = (page: Page) =>
  page.evaluate(() => {
    const section = document.querySelector(
      "[data-testid='home-base'] [data-part='away']",
    );
    if (!section) return null;
    const text = (el: Element | null) =>
      el?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    return {
      heading: text(section.querySelector("h2")),
      rows: [...section.querySelectorAll(":scope > ul > li")].map((row) => ({
        about: row.querySelector(".pf-home-base-rest")
          ? text(row.querySelector(".pf-home-base-rest"))
          : null,
        key:
          row.querySelector<HTMLElement>("[data-agent-key]")?.dataset
            .agentKey ?? null,
        kind: (row as HTMLElement).dataset.away ?? null,
        name: row.querySelector("button")?.getAttribute("aria-label") ?? "",
        sentence: text(row.querySelector(".pf-home-base-lead")),
        time: text(row.querySelector(".pf-home-base-time")),
      })),
      more: [
        ...section.querySelectorAll(
          ":scope > :not(h2):not(ul):not(.pf-home-base-talk)",
        ),
      ].map(text),
      talk: section.querySelector(".pf-home-base-talk")
        ? text(section.querySelector(".pf-home-base-talk"))
        : null,
      rooms: [...section.querySelectorAll(".pf-home-base-talk button")].map(
        text,
      ),
    };
  });

const labels = async (page: Page) =>
  (await read(page)).sections.map((section) => section.label);

/** Where every section and every row of Home stands. */
const placesOnHome = (page: Page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll(
        "[data-testid='home-base'] .pf-home-base-section, [data-testid='home-base'] .pf-home-base-section > ul > li",
      ),
    ].map((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [x, y, width, height].map((n) => Math.round(n * 10) / 10);
    }),
  );

/**
 * The story of case 2 (round 2): on Home at the start, he does something
 * two minutes in, then goes to a chat; ten minutes later he is away; while
 * he is away Luca finishes Mapping the app, Atlas cannot finish Check the
 * landing copy, Atlas opens a pull request in #engineering, Wren posts in
 * #design and Luca in #general; at thirty minutes he is back, in the chat,
 * and then opens Home. What happened when.
 */
async function awayAndBack(page: Page) {
  await idle(page, 2);
  const here = await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await expect(page.getByTestId("home-base")).toHaveCount(0);
  await idle(page, 12);
  const mapped = await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 5);
  const landing = await endTask(page, "home-task-landing", "failed");
  await idle(page, 3);
  const pulled = await signWork(
    page,
    ATLAS,
    KIND_GIT_PULL_REQUEST,
    "Smaller images for the landing page",
    "engineering",
  );
  await idle(page, 2);
  const wren = await signed(
    page,
    WREN,
    "The Tidepool words are in the folder.",
  );
  await idle(page, 1);
  await sign(page, LUCA, "The release notes are drafted.", "general");
  await idle(page, 5);
  const back = await input(page);
  await goTo(page, "/dashboard");
  await expect(page.getByTestId("home-base")).toBeVisible();
  return {
    back,
    design: wren.roomId,
    here,
    landing,
    mapped,
    pulled,
    said: wren.at,
  };
}

const THREE = (times: Awaited<ReturnType<typeof awayAndBack>>) => [
  {
    kind: "record",
    key: ATLAS,
    sentence: "Atlas opened a pull request",
    time: clockText(times.pulled),
  },
  {
    kind: "task",
    key: ATLAS,
    sentence: "Atlas could not finish “Check the landing copy”",
    time: clockText(times.landing),
  },
  {
    kind: "task",
    key: LUCA,
    sentence: "Luca finished “Mapping the app”",
    time: clockText(times.mapped),
  },
];

/** Case 2's line: Luca's message is the newer, so general comes first. */
const TALK = "2 messages in general and design";

const shapeOf = (
  rows: NonNullable<Awaited<ReturnType<typeof awaySection>>>["rows"],
) =>
  rows.map(({ key, kind, sentence, time }) => ({
    key,
    kind,
    sentence,
    time: plain(time),
  }));

test("WP-69: the first time ever there is no story, and no section", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  expect(await awaySection(page)).toBeNull();
  // A task ends while he is here: it is not a story either.
  await endTask(page, "home-task-mapping", "succeeded");
  await page.waitForTimeout(1500);
  expect(await awaySection(page)).toBeNull();
  expect(await labels(page)).toEqual([
    "Waiting on you",
    "Where you left off",
    "In motion",
  ]);
  const kept = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) =>
      key.startsWith("polyphonic-home-away"),
    ),
  );
  measure("wp69-first-run", { kept });
  expect(errors).toEqual([]);
  await context.close();
});

for (const look of [
  {
    height: 800,
    mode: "dark" as const,
    still: "wp69-away-1280-dark.png",
    width: 1280,
  },
  {
    height: 800,
    mode: "light" as const,
    still: "wp69-away-800-light.png",
    width: 800,
  },
])
  test(`WP-69: away half an hour, two tasks end and a pull request is opened: three rows, newest first; two messages in two rooms: the line (${look.width}, ${look.mode})`, async ({
    browser,
  }) => {
    const { context, errors, page } = await boot(browser, {
      fixture: awayFixture(),
      height: look.height,
      mode: look.mode,
      width: look.width,
    });
    await settle(page);
    const times = await awayAndBack(page);
    const section = page.locator("[data-part='away']");
    await expect(section).toBeVisible({ timeout: 15_000 });
    await expect(section.locator(":scope > ul > li")).toHaveCount(3);
    const shown = await awaySection(page);
    measure(`wp69-away-${look.width}-${look.mode}`, { shown, times });
    expect(plain(shown?.heading ?? "")).toBe(
      plain(`While you were away since ${clockText(times.here)}`),
    );
    expect(shapeOf(shown?.rows ?? [])).toEqual(THREE(times));
    // The pull request's row says it as All activity says it; a task's
    // says nothing more than its sentence.
    expect(shown?.rows[0]?.about).toBe(
      "Smaller images for the landing page · engineering",
    );
    expect(shown?.rows[1]?.about).toBeNull();
    expect(shown?.more).toEqual([]);
    // What was said: one quiet line, the section's last, each room a door.
    expect(shown?.talk).toBe(TALK);
    expect(shown?.rows).toHaveLength(3);
    expect(shown?.rooms).toEqual(["general", "design"]);
    // In its place: after Waiting on you, before Where you left off.
    expect(await labels(page)).toEqual([
      "Waiting on you",
      plain(`While you were away since ${clockText(times.here)}`),
      "Where you left off",
      "In motion",
    ]);
    // What ended is not in motion.
    const motion = page.getByRole("region", { name: "In motion" });
    await expect(motion.getByText("Mapping the app")).toHaveCount(0);
    await expect(motion.getByText("Check the landing copy")).toHaveCount(0);
    // Screen readers hear the heading with its time.
    await expect(
      page.getByRole("region", { name: /^While you were away since / }),
    ).toBeVisible();
    // No sideways scroll.
    const sideways = await page.evaluate(() => {
      const scroller = document.querySelector(".pf-home-scroll");
      return {
        page:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        scroll: scroller ? scroller.scrollWidth - scroller.clientWidth : null,
      };
    });
    measure(`wp69-away-sideways-${look.width}-${look.mode}`, sideways);
    expect(sideways).toEqual({ page: 0, scroll: 0 });
    await page.mouse.move(2, look.height - 10);
    // The section in view, as he would scroll to it.
    await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await waitForAnimations(page);
    measure(
      `wp69-still-${look.still}`,
      await still(page, path.join(SHOTS, look.still)),
    );
    expect(errors).toEqual([]);
    await context.close();
  });

test("WP-69: a quick visit to a chat without seeing Home, then away again: the story keeps growing, since stays", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  await idle(page, 2);
  const here = await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  const mapped = await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 5);
  const landing = await endTask(page, "home-task-landing", "failed");
  await idle(page, 1);
  const said = await sign(page, WREN, "The Tidepool words are in the folder.");
  await idle(page, 9);
  // Back in the chat for a minute; Home is never seen.
  await input(page);
  await idle(page, 1);
  await input(page);
  // Away again; one more thing happens.
  await idle(page, 12);
  const more = await signWork(
    page,
    ATLAS,
    KIND_GIT_ISSUE,
    "The hero image is blurry on phones",
    "engineering",
  );
  await idle(page, 3);
  await input(page);
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  await expect(section.locator(":scope > ul > li")).toHaveCount(3, {
    timeout: 15_000,
  });
  const shown = await awaySection(page);
  measure("wp69-quick-visit", { here, landing, mapped, more, said, shown });
  expect(shown?.talk).toBe("1 message in design");
  expect(plain(shown?.heading ?? "")).toBe(
    plain(`While you were away since ${clockText(here)}`),
  );
  expect(shapeOf(shown?.rows ?? [])).toEqual([
    {
      kind: "record",
      key: ATLAS,
      sentence: "Atlas filed an issue",
      time: plain(clockText(more)),
    },
    {
      kind: "task",
      key: ATLAS,
      sentence: "Atlas could not finish “Check the landing copy”",
      time: plain(clockText(landing)),
    },
    {
      kind: "task",
      key: LUCA,
      sentence: "Luca finished “Mapping the app”",
      time: plain(clockText(mapped)),
    },
  ]);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: he sees Home, goes away, nothing happens: no section when he is back", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  await input(page);
  await idle(page, 12);
  await page.waitForTimeout(500);
  await input(page);
  await page.waitForTimeout(1500);
  expect(await awaySection(page)).toBeNull();
  // Seen, then away with a story, then seen again: away once more and the
  // story is gone.
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  await expect(page.locator("[data-part='away'] > ul > li")).toHaveCount(1, {
    timeout: 15_000,
  });
  await input(page);
  await page.waitForTimeout(500);
  await idle(page, 12);
  await page.waitForTimeout(500);
  await input(page);
  await expect(page.locator("[data-part='away']")).toHaveCount(0, {
    timeout: 15_000,
  });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: away with Home on screen the story is live; back, nothing moves and nothing more is added", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  const here = await input(page);
  await idle(page, 12);
  // Live while away: a task ends, a row comes.
  const mapped = await endTask(page, "home-task-mapping", "succeeded");
  const rows = page.locator("[data-part='away'] > ul > li");
  await expect(rows).toHaveCount(1, { timeout: 15_000 });
  // An agent says something while he is away: the line comes as the record
  // is read again, and its number rises with the next.
  const talk = page.locator("[data-part='away'] .pf-home-base-talk");
  await idle(page, 1);
  const said = await sign(page, WREN, "The Tidepool words are in the folder.");
  await idle(page, 2);
  await expect(talk).toHaveText("1 message in design", { timeout: 15_000 });
  await sign(page, LUCA, "The release notes are drafted.", "general");
  await idle(page, 2);
  await expect(talk).toHaveText("2 messages in general and design", {
    timeout: 15_000,
  });
  // A piece of work signed while he is away: a row comes, live.
  const pulled = await signWork(
    page,
    ATLAS,
    KIND_GIT_PULL_REQUEST,
    "Smaller images for the landing page",
    "engineering",
  );
  await idle(page, 2);
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  await page.waitForTimeout(1000);
  const before = await placesOnHome(page);
  // He comes back: nothing on the page moves.
  await input(page);
  await page.waitForTimeout(1500);
  const after = await placesOnHome(page);
  // Here, on Home, a task ends: In motion loses it, the story does not gain it.
  const motion = page.getByRole("region", { name: "In motion" });
  await expect(motion.getByText("Check the landing copy")).toBeVisible();
  await endTask(page, "home-task-landing", "failed");
  await expect(motion.getByText("Check the landing copy")).toHaveCount(0);
  await page.waitForTimeout(1500);
  const shown = await awaySection(page);
  measure("wp69-live-and-fixed", {
    after,
    before,
    here,
    mapped,
    pulled,
    said,
    shown,
  });
  expect(after).toEqual(before);
  expect(shapeOf(shown?.rows ?? [])).toEqual([
    {
      kind: "record",
      key: ATLAS,
      sentence: "Atlas opened a pull request",
      time: plain(clockText(pulled)),
    },
    {
      kind: "task",
      key: LUCA,
      sentence: "Luca finished “Mapping the app”",
      time: plain(clockText(mapped)),
    },
  ]);
  expect(shown?.talk).toBe("2 messages in general and design");
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: the story survives a quit and a start", async ({ browser }) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  const here = await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  const mapped = await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 3);
  await input(page);
  // Quit and start again, the storage kept; then Home. The mock's records
  // live in the page and start over, so the ended task is put back as the
  // backend keeps it, at the time it ended.
  await page.reload();
  await expect(page.locator("[data-shell-rail]")).toBeVisible({
    timeout: 20_000,
  });
  await endTask(page, "home-task-mapping", "succeeded", mapped);
  await goTo(page, "/dashboard");
  const rows = page.locator("[data-part='away'] > ul > li");
  await expect(rows).toHaveCount(1, { timeout: 15_000 });
  const shown = await awaySection(page);
  measure("wp69-restart", { here, mapped, shown });
  expect(plain(shown?.heading ?? "")).toBe(
    plain(`While you were away since ${clockText(here)}`),
  );
  expect(shown?.rows[0]?.sentence).toBe("Luca finished “Mapping the app”");
  expect(errors).toEqual([]);
  await context.close();
});

const BRAVO = {
  addedAt: "2026-01-02T00:00:00.000Z",
  id: "e2e-second-community",
  name: "Bravo",
  relayUrl: "ws://localhost:3001",
};

test("WP-69: a community switch never shows one community's story in another", async ({
  browser,
}) => {
  const context = await browser.newContext({
    colorScheme: "dark",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    viewport: { width: 1280, height: 800 },
  });
  await context.clock.install({ time: CLOCK });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  await installMockBridge(page, {
    managedAgents: AGENTS.map((agent) => ({ ...agent })),
    ...WAITING,
  });
  await page.addInitScript(
    ({ bravo, fixture, key }) => {
      const overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      overrides["shell-frame"] = true;
      overrides["home-base"] = true;
      localStorage.setItem(key, JSON.stringify(overrides));
      localStorage.setItem("buzz-theme", "vitesse-black");
      localStorage.setItem("buzz-follow-system", "false");
      const list = JSON.parse(localStorage.getItem("buzz-communities") ?? "[]");
      if (!list.some((each: { id: string }) => each.id === bravo.id))
        list.push({ ...bravo, pubkey: list[0]?.pubkey });
      localStorage.setItem("buzz-communities", JSON.stringify(list));
      (
        window as Window & { __BUZZ_E2E_HARNESS_DASHBOARD__?: unknown }
      ).__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
    },
    {
      bravo: BRAVO,
      fixture: awayFixture(),
      key: FEATURE_OVERRIDES_STORAGE_KEY,
    },
  );
  // Luca's personal-home gate returns the app to the personal home after
  // any switch; to see a switch land, the home follows the active
  // community, as shell-avatar.spec.ts does: a test seam only.
  await page.addInitScript(() => {
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      return getItem.call(
        this,
        key === "luca-personal-home-tenancy.v1"
          ? "buzz-active-community-id"
          : key,
      );
    };
  });
  await page.goto("/#/dashboard");
  await expect(page.getByTestId("home-base")).toBeVisible({ timeout: 30_000 });
  await settle(page);
  await input(page);
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  const rows = page.locator("[data-part='away'] > ul > li");
  await expect(rows).toHaveCount(1, { timeout: 15_000 });
  await input(page);
  // To Bravo: its own Home has no story.
  const avatar = page.locator('[data-testid="shell-profile-avatar-button"]');
  await avatar.click();
  await page.getByTestId(`shell-community-switch-${BRAVO.id}`).click();
  await expect
    .poll(
      () =>
        page.evaluate(() => localStorage.getItem("buzz-active-community-id")),
      { timeout: 20_000 },
    )
    .toBe(BRAVO.id);
  await goTo(page, "/dashboard");
  await expect(page.getByTestId("home-base")).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  const inBravo = await awaySection(page);
  // And back: the first community's story is its own still.
  await avatar.click();
  await page
    .getByTestId("shell-community-switch-e2e-default-community")
    .click();
  await expect
    .poll(
      () =>
        page.evaluate(() => localStorage.getItem("buzz-active-community-id")),
      { timeout: 20_000 },
    )
    .toBe("e2e-default-community");
  await goTo(page, "/dashboard");
  await expect(rows).toHaveCount(1, { timeout: 30_000 });
  const kept = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) =>
      key.startsWith("polyphonic-home-away"),
    ),
  );
  measure("wp69-community-switch", { inBravo, kept });
  expect(inBravo).toBeNull();
  expect(kept.length).toBe(2);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: a record that fails says so in the section's place, and Try again brings the rows", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fail: ["list_all_runtime_tasks"],
    fixture: awayFixture(),
  });
  await settle(page);
  const here = await input(page);
  await idle(page, 12);
  const said = await signWork(
    page,
    WREN,
    KIND_GIT_ISSUE,
    "The Tidepool page needs a preview badge",
    "design",
  );
  await idle(page, 2);
  await input(page);
  const section = page.locator("[data-part='away']");
  const line = section.locator(".pf-home-base-failed");
  await expect(line).toHaveText(
    "What happened while you were away could not be loaded. Try again",
    { timeout: 15_000 },
  );
  // Never a part of the story as if it were all of it.
  await expect(section.locator(":scope > ul > li")).toHaveCount(0);
  await answerNow(page, ["list_all_runtime_tasks"]);
  const focus = await tryAgain(page, line);
  await expect(section.locator(":scope > ul > li")).toHaveCount(1);
  const shown = await awaySection(page);
  measure("wp69-failed-then-try-again", { focus, here, said, shown });
  expect(shown?.rows[0]?.sentence).toBe("Wren filed an issue");
  expect(focus.later.section).toBe("While you were away");
  expect(focus.later.row).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: a record silent for eight seconds is shown as not loaded, and its rows replace the line when it answers", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
    hold: {},
  });
  await settle(page);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 2);
  await input(page);
  // The agents behind the signed record stop answering; Home opens.
  await page.evaluate(() => {
    (
      window as Window & { __LISTS__?: { keep: (command: string) => void } }
    ).__LISTS__?.keep("list_managed_agents");
  });
  // Its answer is forgotten: the read starts again and is kept waiting
  // (not awaited, as it never answers until let).
  await page.evaluate(() => {
    void (
      window as Window & {
        __BUZZ_E2E_QUERY_CLIENT__?: {
          resetQueries: (input: { queryKey: string[] }) => Promise<void>;
        };
      }
    ).__BUZZ_E2E_QUERY_CLIENT__?.resetQueries({ queryKey: ["managed-agents"] });
  });
  const opened = await page.evaluate(() => performance.now());
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  const line = section.locator(".pf-home-base-failed");
  await expect(line).toBeVisible({ timeout: 15_000 });
  const lineAt = await page.evaluate(() => performance.now());
  await expect(section.locator(":scope > ul > li")).toHaveCount(0);
  await answerNow(page, ["list_managed_agents"]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(section.locator(":scope > ul > li")).toHaveCount(1);
  measure("wp69-silent", { after: lineAt - opened });
  expect(lineAt - opened).toBeGreaterThanOrEqual(7900);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: seven pieces of work: five rows and `and 2 more`, which opens All activity; with messages too, the line under it", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 1);
  await endTask(page, "home-task-landing", "stopped");
  const work: [string, number, string, string][] = [
    [WREN, KIND_GIT_PATCH, "Tidepool words for the folder", "design"],
    [ATLAS, KIND_GIT_PULL_REQUEST, "Smaller landing images", "engineering"],
    [LUCA, KIND_GIT_ISSUE, "The release notes miss beta 7", "general"],
    [WREN, KIND_FORUM_POST, "Two more screens to look at", "design"],
    [
      ATLAS,
      KIND_JOB_RESULT,
      "The images are a third of the size now.",
      "engineering",
    ],
  ];
  for (const [index, [who, kind, words, room]] of work.entries()) {
    await idle(page, 1 + index);
    await signWork(page, who, kind, words, room);
  }
  // And three messages, in three rooms, a minute apart: two in the same
  // second would be ordered by their ids.
  await idle(page, 1);
  await sign(page, WREN, "The Tidepool words are in the folder.", "design");
  await idle(page, 1);
  await sign(page, ATLAS, "Checked every claim on the page.", "engineering");
  await idle(page, 1);
  await sign(page, LUCA, "The release notes are drafted.", "general");
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  await expect(section.locator(":scope > ul > li")).toHaveCount(5, {
    timeout: 15_000,
  });
  const shown = await awaySection(page);
  measure("wp69-seven", shown);
  expect(shown?.more).toEqual(["and 2 more"]);
  expect(shown?.rows.map((row) => row.sentence)).toEqual([
    "Atlas returned a job result",
    "Wren opened a forum post",
    "Luca filed an issue",
    "Atlas opened a pull request",
    "Wren submitted a patch",
  ]);
  // The line is the section's last, under `and 2 more`.
  expect(shown?.talk).toBe("3 messages in general, engineering and design");
  expect(
    await section.evaluate((el) => el.lastElementChild?.className ?? ""),
  ).toBe("pf-home-base-talk");
  await page.mouse.move(2, 790);
  await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await waitForAnimations(page);
  measure(
    "wp69-still-more",
    await still(page, path.join(SHOTS, "wp69-away-more-1280-dark.png")),
  );
  await section.getByRole("button", { name: "and 2 more" }).click();
  await expect(page.getByTestId("all-activity-card")).toBeVisible({
    timeout: 15_000,
  });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: a row opens its thing: a task where All work opens it, a signed item where All activity does; a room's name in the line opens that room", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  const { design } = await awayAndBack(page);
  const rows = page.locator("[data-part='away'] > ul > li");
  await expect(rows).toHaveCount(3, { timeout: 15_000 });
  await rows.nth(2).getByRole("button").click();
  await expect
    .poll(() => page.evaluate(() => window.location.hash))
    .toContain("task=home-task-mapping");
  const task = await page.evaluate(() => window.location.hash);
  await goTo(page, "/dashboard");
  await expect(rows).toHaveCount(3, { timeout: 15_000 });
  await rows.nth(0).getByRole("button").click();
  await expect
    .poll(() => page.evaluate(() => window.location.hash))
    .toContain("/channels/");
  const record = await page.evaluate(() => window.location.hash);
  // The line's rooms: design opens design.
  expect(design).toBeTruthy();
  await goTo(page, "/dashboard");
  const talk = page.locator("[data-part='away'] .pf-home-base-talk");
  await expect(talk).toHaveText(TALK, { timeout: 15_000 });
  await talk.getByRole("button", { name: "design", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.location.hash))
    .toContain(`/channels/${design}`);
  const room = await page.evaluate(() => window.location.hash);
  measure("wp69-opens", { design, record, room, task });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: only messages: the heading and the line alone", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  const here = await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await sign(page, WREN, "The Tidepool words are in the folder.", "design");
  await idle(page, 1);
  await sign(page, ATLAS, "Checked every claim on the page.", "engineering");
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  const talk = section.locator(".pf-home-base-talk");
  await expect(talk).toHaveText("2 messages in engineering and design", {
    timeout: 15_000,
  });
  const shown = await awaySection(page);
  measure("wp69-only-messages", { here, shown });
  expect(plain(shown?.heading ?? "")).toBe(
    plain(`While you were away since ${clockText(here)}`),
  );
  expect(shown?.rows).toEqual([]);
  await expect(section.locator(":scope > ul")).toHaveCount(0);
  expect(shown?.more).toEqual([]);
  await page.mouse.move(2, 790);
  await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await waitForAnimations(page);
  measure(
    "wp69-still-only-messages",
    await still(
      page,
      path.join(SHOTS, "wp69-away-only-messages-1280-dark.png"),
    ),
  );
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: messages in five rooms: three named, newest first, then `and 2 others`, which is not a door", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  for (const room of [
    "general",
    "random",
    "watercooler",
    "engineering",
    "design",
  ]) {
    await idle(page, 1);
    await sign(page, WREN, `Something said in ${room}.`, room);
  }
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const talk = page.locator("[data-part='away'] .pf-home-base-talk");
  await expect(talk).toHaveText(
    "5 messages in design, engineering, watercooler and 2 others",
    { timeout: 15_000 },
  );
  const shown = await awaySection(page);
  measure("wp69-more-rooms", shown);
  expect(shown?.rooms).toEqual(["design", "engineering", "watercooler"]);
  expect(shown?.rows).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: edits, reactions, deletions and accepted jobs make no row and no count", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  const other = "f".repeat(64);
  const leftOut: [number, string][] = [
    [KIND_STREAM_MESSAGE_EDIT, "The words, edited."],
    [KIND_REACTION, "+"],
    [KIND_DELETION, ""],
    [KIND_JOB_ACCEPTED, ""],
  ];
  for (const [kind, content] of leftOut) {
    await idle(page, 1);
    await signed(page, WREN, content, "random", {
      kind,
      tags: [["e", other]],
    });
  }
  // One piece of work among them, so the record is known to be read.
  await idle(page, 1);
  const filed = await signWork(
    page,
    WREN,
    KIND_GIT_ISSUE,
    "The Tidepool page needs a preview badge",
    "design",
  );
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const rows = page.locator("[data-part='away'] > ul > li");
  await expect(rows).toHaveCount(1, { timeout: 15_000 });
  await page.waitForTimeout(1000);
  const shown = await awaySection(page);
  measure("wp69-left-out", { filed, shown });
  expect(shapeOf(shown?.rows ?? [])).toEqual([
    {
      kind: "record",
      key: WREN,
      sentence: "Wren filed an issue",
      time: plain(clockText(filed)),
    },
  ]);
  expect(shown?.talk).toBeNull();
  expect(shown?.more).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: a task's title is quoted in curly quotes, a quote mark inside it kept", async ({
  browser,
}) => {
  const fixture = awayFixture();
  const landing = fixture.tasks.find(
    (task) => task.taskId === "home-task-landing",
  );
  if (!landing) throw new Error("No landing task.");
  landing.summary = 'Check the "Ready" copy';
  const { context, errors, page } = await boot(browser, { fixture });
  await settle(page);
  await awayAndBack(page);
  const rows = page.locator("[data-part='away'] > ul > li");
  await expect(rows).toHaveCount(3, { timeout: 15_000 });
  const shown = await awaySection(page);
  measure("wp69-quoted", shown);
  expect(shown?.rows.map((row) => row.sentence)).toEqual([
    "Atlas opened a pull request",
    'Atlas could not finish “Check the "Ready" copy”',
    "Luca finished “Mapping the app”",
  ]);
  expect(errors).toEqual([]);
  await context.close();
});

/** His chat with one agent, as Home holds it: its id. */
const chatWith = (page: Page, agent: string) =>
  page.evaluate((agent) => {
    const client = (
      window as Window & {
        __BUZZ_E2E_QUERY_CLIENT__?: {
          getQueryData: (key: string[]) => unknown;
        };
      }
    ).__BUZZ_E2E_QUERY_CLIENT__;
    const channels = (client?.getQueryData(["channels"]) ?? []) as {
      channelType: string;
      id: string;
      memberPubkeys: string[];
      participantPubkeys: string[];
    }[];
    const found = channels.find((channel) => {
      const people = channel.participantPubkeys.length
        ? channel.participantPubkeys
        : channel.memberPubkeys;
      return (
        channel.channelType === "dm" &&
        people.length === 2 &&
        people.some((key) => key.toLowerCase() === agent)
      );
    });
    return found?.id ?? null;
  }, agent);

/** An agent posts a message in a conversation named by its id. When. */
const signIn = (page: Page, pubkey: string, content: string, id: string) =>
  page.evaluate(
    ({ content, id, pubkey }) => {
      const createdAt = Math.floor(Date.now() / 1000);
      (
        window as Window & {
          __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: object) => unknown;
        }
      ).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelId: id,
        content,
        createdAt,
        kind: 9,
        pubkey,
      });
      return createdAt * 1000;
    },
    { content, id, pubkey },
  );

/** How many times a list's command has been read. */
const timesRead = (page: Page, command: string) =>
  page.evaluate(
    (command) =>
      (window as Window & { __LISTS__?: { calls: Record<string, number> } })
        .__LISTS__?.calls[command] ?? 0,
    command,
  );

/** Presses a line's Try again from the keyboard while its list is still
 *  silent: how many new reads were sent in the second after. */
async function pressWhileSilent(page: Page, line: Locator, command: string) {
  const before = await timesRead(page, command);
  await line.getByRole("button", { name: "Try again" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1000);
  return (await timesRead(page, command)) - before;
}

test("WP-69 round 3: a chat with one agent is `your chat with Luca`, alone, and its name opens it", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  const chat = await chatWith(page, LUCA);
  expect(chat, "Luca's own chat is in what Home holds").toBeTruthy();
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await signIn(page, LUCA, "The map of the app is done.", chat ?? "");
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const talk = page.locator("[data-part='away'] .pf-home-base-talk");
  await expect(talk).toHaveText("1 message in your chat with Luca", {
    timeout: 15_000,
  });
  const shown = await awaySection(page);
  measure("wp69r3-chat-alone", { chat, shown });
  expect(shown?.rooms).toEqual(["your chat with Luca"]);
  await talk
    .getByRole("button", { name: "your chat with Luca", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => window.location.hash))
    .toContain(`/channels/${chat}`);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 3: a chat with one agent among others, and the names in Change…'s ink", async ({
  browser,
}) => {
  const seen: Record<string, unknown> = {};
  for (const mode of ["dark", "light"] as const) {
    const { context, errors, page } = await boot(browser, {
      fixture: awayFixture(),
      mode,
    });
    await settle(page);
    const chat = await chatWith(page, LUCA);
    expect(chat).toBeTruthy();
    await idle(page, 2);
    const here = await input(page);
    await goTo(page, `/channels/${GENERAL}`);
    await idle(page, 12);
    const mapped = await endTask(page, "home-task-mapping", "succeeded");
    await idle(page, 5);
    const landing = await endTask(page, "home-task-landing", "failed");
    await idle(page, 3);
    const pulled = await signWork(
      page,
      ATLAS,
      KIND_GIT_PULL_REQUEST,
      "Smaller images for the landing page",
      "engineering",
    );
    await idle(page, 1);
    await signIn(page, LUCA, "The map of the app is done.", chat ?? "");
    await idle(page, 1);
    await sign(page, WREN, "The Tidepool words are in the folder.");
    await idle(page, 1);
    await sign(page, LUCA, "The release notes are drafted.", "general");
    await idle(page, 4);
    await input(page);
    await goTo(page, "/dashboard");
    const section = page.locator("[data-part='away']");
    const talk = section.locator(".pf-home-base-talk");
    await expect(talk).toHaveText(
      "3 messages in general, design and your chat with Luca",
      { timeout: 15_000 },
    );
    await expect(section.locator(":scope > ul > li")).toHaveCount(3);
    const shown = await awaySection(page);
    expect(shown?.rooms).toEqual(["general", "design", "your chat with Luca"]);
    // The names and Waiting on you's Change…, at rest, hovered and focused
    // from the keyboard.
    const change = page
      .locator(
        "[data-part='waiting'] .luca-ask-link[data-testid='needs-you-proposal-change']",
      )
      .first();
    const name = talk.getByRole("button", { name: "design", exact: true });
    const look = (target: Locator) =>
      target.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          background: style.backgroundColor,
          color: style.color,
          outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor} ${style.outlineOffset}`,
          shadow: style.boxShadow,
        };
      });
    // Each read once its colour has finished changing.
    const settled = async (target: Locator) => {
      await waitForAnimations(page);
      await page.waitForTimeout(200);
      return look(target);
    };
    await page.mouse.move(2, 790);
    const rest = {
      change: await settled(change),
      name: await settled(name),
    };
    await change.hover();
    const changeHover = await settled(change);
    await name.hover();
    const nameHover = await settled(name);
    await page.mouse.move(2, 790);
    const focusFromKeys = async (target: Locator) => {
      await target.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      return settled(target);
    };
    const focused = {
      change: await focusFromKeys(change),
      name: await focusFromKeys(name),
    };
    const contrast = await name.evaluate((el) => {
      const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
      const lum = (c: number[]) =>
        c
          .slice(0, 3)
          .map((v) => {
            const x = v / 255;
            return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
          })
          .reduce((t, v, i) => t + v * [0.2126, 0.7152, 0.0722][i], 0);
      const ground = getComputedStyle(
        document.querySelector(".pf-dashboard") as Element,
      ).backgroundColor;
      const words = getComputedStyle(el.parentElement as Element).color;
      const ratio = (a: string, b: string) => {
        const x = lum(rgb(a));
        const y = lum(rgb(b));
        return (
          Math.round(
            ((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100,
          ) / 100
        );
      };
      return {
        name: ratio(getComputedStyle(el).color, ground),
        words: ratio(words, ground),
      };
    });
    seen[mode] = {
      changeHover,
      contrast,
      focused,
      landing,
      mapped,
      nameHover,
      pulled,
      rest,
      shown,
    };
    expect(rest.name.color).toBe(rest.change.color);
    expect(nameHover.color).toBe(changeHover.color);
    // Inside the sentence a focused name is its hover plate with a 2px line
    // along the plate's bottom edge, inside it, in Change…'s ring colour; its
    // own outline is there but transparent, with no offset (round 5).
    const ringColour = focused.change.outline.split(" ").slice(2, -1).join(" ");
    expect(focused.name.outline).toBe("solid 2px rgba(0, 0, 0, 0) 0px");
    expect(focused.name.shadow).toBe(`${ringColour} 0px -2px 0px 0px inset`);
    expect(focused.name.background).toBe(nameHover.background);
    expect(rest.name.shadow).toBe("none");
    expect(nameHover.shadow).toBe("none");
    // The line against the plate it lies on, the plate seen over the page.
    const parts = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const lum = (c: number[]) =>
      c
        .slice(0, 3)
        .map((v) => {
          const x = v / 255;
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        })
        .reduce((t, v, i) => t + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ground = parts(
      await page.evaluate(
        () =>
          getComputedStyle(document.querySelector(".pf-dashboard") as Element)
            .backgroundColor,
      ),
    );
    const plate = parts(focused.name.background);
    const alpha = plate[3] ?? 1;
    const under = [0, 1, 2].map(
      (i) => plate[i] * alpha + ground[i] * (1 - alpha),
    );
    const line = parts(ringColour);
    const lineContrast =
      Math.round(
        ((Math.max(lum(line), lum(under)) + 0.05) /
          (Math.min(lum(line), lum(under)) + 0.05)) *
          100,
      ) / 100;
    seen[`${mode} line`] = {
      line: ringColour,
      lineContrast,
      plate: focused.name.background,
      under: under.map((v) => Math.round(v * 100) / 100),
    };
    expect(lineContrast).toBeGreaterThanOrEqual(3);
    expect(contrast.name).toBeGreaterThanOrEqual(4.5);
    if (mode === "dark") {
      expect(plain(shown?.heading ?? "")).toBe(
        plain(`While you were away since ${clockText(here)}`),
      );
      await page.mouse.move(2, 790);
      // The section at rest: no name left focused by the keys above.
      await page.evaluate(() =>
        (document.activeElement as HTMLElement)?.blur(),
      );
      await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await waitForAnimations(page);
      measure(
        "wp69r3-still-away",
        await still(page, path.join(SHOTS, "wp69r3-away-1280-dark.png")),
      );
    }
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("wp69r3-names-ink", seen);
});

test("WP-69 round 3: the messages line close up, one name hovered (3×, dark)", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
    scale: 3,
  });
  await settle(page);
  const chat = await chatWith(page, LUCA);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await signIn(page, LUCA, "The map of the app is done.", chat ?? "");
  await idle(page, 1);
  await sign(page, WREN, "The Tidepool words are in the folder.");
  await idle(page, 1);
  await sign(page, LUCA, "The release notes are drafted.", "general");
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const talk = page.locator("[data-part='away'] .pf-home-base-talk");
  await expect(talk).toHaveText(
    "3 messages in general, design and your chat with Luca",
    { timeout: 15_000 },
  );
  await talk.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await talk.getByRole("button", { name: "design", exact: true }).hover();
  await waitForAnimations(page);
  const box = await talk.boundingBox();
  if (!box) throw new Error("No messages line.");
  await page.screenshot({
    clip: {
      height: box.height + 24,
      width: Math.min(box.width, 520) + 24,
      x: box.x - 12,
      y: box.y - 12,
    },
    path: path.join(SHOTS, "wp69r3-names-3x.png"),
  });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 3: messages in four rooms end `and 1 other`", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
  });
  await settle(page);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  for (const room of ["general", "random", "engineering", "design"]) {
    await idle(page, 1);
    await sign(page, WREN, `Something said in ${room}.`, room);
  }
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const talk = page.locator("[data-part='away'] .pf-home-base-talk");
  await expect(talk).toHaveText(
    "4 messages in design, engineering, random and 1 other",
    { timeout: 15_000 },
  );
  await expect(talk.getByRole("button")).toHaveCount(3);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 3: a task list silent eight seconds: the away line's Try again asks again, and focus lands on the section's first row", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
    hold: {},
  });
  await settle(page);
  await idle(page, 2);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 5);
  await endTask(page, "home-task-landing", "failed");
  await idle(page, 3);
  await input(page);
  // The task list stops answering, and its answer is forgotten; Home opens.
  await page.evaluate(() => {
    (
      window as Window & { __LISTS__?: { keep: (command: string) => void } }
    ).__LISTS__?.keep("list_all_runtime_tasks");
    void (
      window as Window & {
        __BUZZ_E2E_QUERY_CLIENT__?: {
          resetQueries: (input: { queryKey: string[] }) => Promise<void>;
        };
      }
    ).__BUZZ_E2E_QUERY_CLIENT__?.resetQueries({
      queryKey: ["runtime-tasks-all"],
    });
  });
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  const line = section.locator(".pf-home-base-failed");
  await expect(line).toBeVisible({ timeout: 15_000 });
  const asked = await pressWhileSilent(page, line, "list_all_runtime_tasks");
  // Still silent: the line stays, and can be pressed again.
  await expect(line).toBeVisible();
  const again = await pressWhileSilent(page, line, "list_all_runtime_tasks");
  await answerNow(page, ["list_all_runtime_tasks"]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(section.locator(":scope > ul > li")).toHaveCount(2);
  await page.waitForTimeout(500);
  const focus = await whereFocusIs(page);
  measure("wp69r3-away-silent", { again, asked, focus });
  expect(asked).toBeGreaterThanOrEqual(1);
  expect(again).toBeGreaterThanOrEqual(1);
  expect(focus.section).toBe("While you were away");
  expect(focus.row).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 3: a task list silent eight seconds: In motion's Try again asks again, and focus lands on its first row", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    never: ["list_all_runtime_tasks"],
  });
  await settle(page);
  const motion = page.getByRole("region", { name: "In motion" });
  const line = motion.locator(".pf-home-base-failed");
  await expect(line).toHaveText("Your tasks could not be loaded. Try again", {
    timeout: 15_000,
  });
  const asked = await pressWhileSilent(page, line, "list_all_runtime_tasks");
  await expect(line).toBeVisible();
  await answerNow(page, ["list_all_runtime_tasks"]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(motion.getByText("Mapping the app")).toBeVisible();
  await page.waitForTimeout(500);
  const focus = await whereFocusIs(page);
  measure("wp69r3-motion-silent", { asked, focus });
  expect(asked).toBeGreaterThanOrEqual(1);
  expect(focus.section).toBe("In motion");
  expect(focus.row).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 3: the agents read fails; after Try again focus lands on the away section's first row", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fail: ["list_managed_agents"],
    fixture: awayFixture(),
  });
  await settle(page);
  await idle(page, 2);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 3);
  await signWork(
    page,
    WREN,
    KIND_GIT_ISSUE,
    "The Tidepool page needs a preview badge",
    "design",
  );
  await idle(page, 2);
  await input(page);
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  const line = section.locator(".pf-home-base-failed");
  await expect(line).toBeVisible({ timeout: 20_000 });
  await answerNow(page, ["list_managed_agents"]);
  await line.getByRole("button", { name: "Try again" }).focus();
  await page.keyboard.press("Enter");
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(section.locator(":scope > ul > li")).toHaveCount(2, {
    timeout: 15_000,
  });
  await page.waitForTimeout(500);
  const focus = await whereFocusIs(page);
  measure("wp69r3-agents-failed", { focus });
  expect(focus.section).toBe("While you were away");
  expect(focus.row).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 4: the signed record silent eight seconds: Try again asks it again, it answers, and focus lands on the section's first row", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    fixture: awayFixture(),
    hold: {},
  });
  await settle(page);
  await idle(page, 2);
  await input(page);
  await goTo(page, `/channels/${GENERAL}`);
  await idle(page, 12);
  await endTask(page, "home-task-mapping", "succeeded");
  await idle(page, 3);
  await signWork(
    page,
    WREN,
    KIND_GIT_ISSUE,
    "The Tidepool page needs a preview badge",
    "design",
  );
  await idle(page, 2);
  await input(page);
  // The agents have answered; the signed record stops answering, and what it
  // said is forgotten. Home opens.
  await page.evaluate(() => {
    (
      window as Window & { __LISTS__?: { keep: (command: string) => void } }
    ).__LISTS__?.keep("signed record");
    void (
      window as Window & {
        __BUZZ_E2E_QUERY_CLIENT__?: {
          resetQueries: (input: { queryKey: string[] }) => Promise<void>;
        };
      }
    ).__BUZZ_E2E_QUERY_CLIENT__?.resetQueries({
      queryKey: ["provenance-all"],
    });
  });
  const opened = await page.evaluate(() => performance.now());
  await goTo(page, "/dashboard");
  const section = page.locator("[data-part='away']");
  const line = section.locator(".pf-home-base-failed");
  await expect(line).toBeVisible({ timeout: 15_000 });
  const lineAt = await page.evaluate(() => performance.now());
  const agentsHeld = await page.evaluate(
    () =>
      (
        window as Window & {
          __BUZZ_E2E_QUERY_CLIENT__?: {
            getQueryData: (key: string[]) => unknown;
          };
        }
      ).__BUZZ_E2E_QUERY_CLIENT__?.getQueryData(["managed-agents"]) !==
      undefined,
  );
  const asked = await pressWhileSilent(page, line, "signed record");
  await expect(line).toBeVisible();
  await answerNow(page, ["signed record"]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  await expect(section.locator(":scope > ul > li")).toHaveCount(2, {
    timeout: 15_000,
  });
  await page.waitForTimeout(500);
  const focus = await whereFocusIs(page);
  const shown = await awaySection(page);
  measure("wp69r4-record-silent", {
    agentsHeld,
    asked,
    focus,
    lineAfter: lineAt - opened,
    rows: shown?.rows.map((row) => row.sentence),
  });
  expect(agentsHeld).toBe(true);
  expect(lineAt - opened).toBeGreaterThanOrEqual(7900);
  expect(asked).toBeGreaterThanOrEqual(1);
  expect(focus.section).toBe("While you were away");
  expect(focus.row).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 5: a focused name in the sentence is its plate and a line under it, nothing drawn outside it, and the sentence never moves (3×, dark and light)", async ({
  browser,
}) => {
  const seen: Record<string, unknown> = {};
  for (const mode of ["dark", "light"] as const) {
    const { context, errors, page } = await boot(browser, {
      fixture: awayFixture(),
      mode,
      scale: 3,
    });
    await settle(page);
    const chat = await chatWith(page, LUCA);
    await input(page);
    await goTo(page, `/channels/${GENERAL}`);
    await idle(page, 12);
    await signIn(page, LUCA, "The map of the app is done.", chat ?? "");
    await idle(page, 1);
    await sign(page, WREN, "The Tidepool words are in the folder.");
    await idle(page, 1);
    await sign(page, LUCA, "The release notes are drafted.", "general");
    await idle(page, 2);
    await input(page);
    await goTo(page, "/dashboard");
    const talk = page.locator("[data-part='away'] .pf-home-base-talk");
    await expect(talk).toHaveText(
      "3 messages in general, design and your chat with Luca",
      { timeout: 15_000 },
    );
    await talk.evaluate((el) => el.scrollIntoView({ block: "center" }));
    // Where the sentence and each name sit.
    const layout = () =>
      talk.evaluate((el) => {
        const box = (r: DOMRect) => ({
          bottom: Math.round(r.bottom * 100) / 100,
          left: Math.round(r.left * 100) / 100,
          right: Math.round(r.right * 100) / 100,
          top: Math.round(r.top * 100) / 100,
        });
        const whole = document.createRange();
        whole.selectNodeContents(el);
        return {
          names: [...el.querySelectorAll("button")].map((b) =>
            box(b.getBoundingClientRect()),
          ),
          sentence: {
            height: Math.round(el.getBoundingClientRect().height * 100) / 100,
            width: Math.round(whole.getBoundingClientRect().width * 100) / 100,
          },
        };
      });
    // What a name draws, from its style.
    const marks = (name: string) =>
      talk.getByRole("button", { name, exact: true }).evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          background: style.backgroundColor,
          outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor} ${style.outlineOffset}`,
          shadow: style.boxShadow,
        };
      });
    // Each once its colour has finished changing.
    const settledNow = async () => {
      await waitForAnimations(page);
      await page.waitForTimeout(200);
    };
    const talkBox = await talk.boundingBox();
    if (!talkBox) throw new Error("No messages line.");
    const clip = {
      height: talkBox.height + 24,
      width: Math.min(talkBox.width, 520) + 24,
      x: talkBox.x - 12,
      y: talkBox.y - 12,
    };
    const shot = () =>
      page.screenshot({ animations: "disabled", caret: "hide", clip });
    // Which pixels of two pictures of the line differ, inside a name's box
    // and outside it (the box widened to whole pixels).
    const differ = (
      a: Buffer,
      b: Buffer,
      own: { left: number; right: number; top: number; bottom: number },
    ) =>
      page.evaluate(
        async ({ a, b, clip, own, scale }) => {
          const load = async (src: string) => {
            const image = new Image();
            image.src = src;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const pen = canvas.getContext("2d") as CanvasRenderingContext2D;
            pen.drawImage(image, 0, 0);
            return pen.getImageData(0, 0, canvas.width, canvas.height);
          };
          const [x, y] = await Promise.all([load(a), load(b)]);
          // The box in the picture's pixels: its edges and the picture's
          // corner each snapped to whole device pixels, as the screen draws
          // them.
          const edge = (
            at: number,
            from: number,
            round: (n: number) => number,
          ) => round(at * scale) - Math.floor(from * scale);
          const left = edge(own.left, clip.x, Math.floor);
          const right = edge(own.right, clip.x, Math.ceil);
          const top = edge(own.top, clip.y, Math.floor);
          const bottom = edge(own.bottom, clip.y, Math.ceil);
          let inside = 0;
          let outside = 0;
          // Where any difference outside lies, in the picture's pixels.
          const where = { bottom: -1, left: x.width, right: -1, top: x.height };
          for (let j = 0; j < x.height; j += 1)
            for (let i = 0; i < x.width; i += 1) {
              const k = (j * x.width + i) * 4;
              if (
                x.data[k] === y.data[k] &&
                x.data[k + 1] === y.data[k + 1] &&
                x.data[k + 2] === y.data[k + 2] &&
                x.data[k + 3] === y.data[k + 3]
              )
                continue;
              if (i >= left && i < right && j >= top && j < bottom) inside += 1;
              else {
                outside += 1;
                where.left = Math.min(where.left, i);
                where.right = Math.max(where.right, i);
                where.top = Math.min(where.top, j);
                where.bottom = Math.max(where.bottom, j);
              }
            }
          return {
            box: { bottom, left, right, top },
            inside,
            outside,
            size: [x.width, x.height],
            where: outside ? where : null,
          };
        },
        {
          a: `data:image/png;base64,${a.toString("base64")}`,
          b: `data:image/png;base64,${b.toString("base64")}`,
          clip,
          own,
          scale: 3,
        },
      );
    await page.mouse.move(2, 790);
    await settledNow();
    const rest = await layout();
    const restShot = await shot();
    const change = page
      .locator(
        "[data-part='waiting'] .luca-ask-link[data-testid='needs-you-proposal-change']",
      )
      .first();
    await change.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await settledNow();
    const changeFocused = await change.evaluate((el) => {
      const style = getComputedStyle(el);
      return `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor} ${style.outlineOffset}`;
    });
    const ringColour = changeFocused.split(" ").slice(2, -1).join(" ");
    const here: Record<string, unknown> = { changeFocused, rest };
    for (const name of ["general", "design"]) {
      const button = talk.getByRole("button", { name, exact: true });
      const index = name === "general" ? 0 : 1;
      await button.hover();
      await settledNow();
      const hovered = {
        layout: await layout(),
        marks: await marks(name),
      };
      await page.mouse.move(2, 790);
      await button.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await settledNow();
      const focused = {
        layout: await layout(),
        marks: await marks(name),
        pixels: await differ(restShot, await shot(), rest.names[index]),
      };
      here[name] = { focused, hovered };
      // Kept as it is seen, before anything is asked of it.
      measure("wp69r5-focus-mark", { ...seen, [mode]: here });
      expect(focused.layout).toEqual(rest);
      expect(hovered.layout).toEqual(rest);
      expect(focused.marks.background).toBe(hovered.marks.background);
      expect(focused.marks.shadow).toBe(`${ringColour} 0px -2px 0px 0px inset`);
      expect(focused.marks.outline).toBe("solid 2px rgba(0, 0, 0, 0) 0px");
      expect(hovered.marks.shadow).toBe("none");
      expect(
        focused.pixels.inside,
        `${name}: the plate and line are drawn`,
      ).toBeGreaterThan(0);
      expect(focused.pixels.outside, `${name}: nothing outside its box`).toBe(
        0,
      );
    }
    seen[mode] = here;
    // The still: keyboard focus on `general`, which a comma and then
    // `design` follow.
    const general = talk.getByRole("button", { name: "general", exact: true });
    await general.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await settledNow();
    await page.screenshot({
      clip,
      path: path.join(
        SHOTS,
        mode === "dark"
          ? "wp69r5-name-focused-3x.png"
          : "wp69r5-name-focused-3x-light.png",
      ),
    });
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("wp69r5-focus-mark", seen);
});

/** When Home opened: when it set its own second, as it first drew (the
 *  boot's `second`). */
const homeOpened = (page: Page) =>
  page.evaluate(
    () =>
      (window as Window & { __HOME_SECOND__?: number[] })
        .__HOME_SECOND__?.[0] ?? null,
  );

/** Round 6's silent reads: each part's own line at eight seconds, Try again
 *  asks again, the read answers, the part fills, focus as for a failed
 *  read. */
const SILENT_PARTS: Array<{
  name: string;
  command: string;
  words: string;
  /** What the part shows once the read answers. */
  filled: (page: Page) => Locator;
  focus: { bar?: boolean; row?: number; section?: string };
  /** Luca's own chat opened first, as the harness tests do. */
  settle?: boolean;
}> = [
  {
    name: "the conversation list",
    command: "get_channels",
    words: "Conversations could not be loaded.",
    filled: (page) => page.locator("[data-place='conversation']").first(),
    focus: { row: 0, section: "Where you left off" },
  },
  {
    name: "On this Mac",
    command: "list_runtime_connection_status",
    words: "The tools on this Mac could not be checked.",
    filled: (page) => page.locator(".pf-home-base-mac").first(),
    // Nothing follows it: the message bar.
    focus: { bar: true },
  },
  {
    name: "Codex's session list",
    command: "list_harness_sessions codex",
    words: "Codex sessions could not be loaded.",
    // A Codex session among the places, which only its list can bring.
    filled: (page) =>
      page.locator("[data-part='left-off'] [aria-label*='in Codex']").first(),
    focus: { row: 0, section: "Where you left off" },
    settle: true,
  },
];

for (const part of SILENT_PARTS)
  test(`WP-69 round 6: ${part.name} silent: its line at eight seconds, Try again asks again, it answers, the part fills`, async ({
    browser,
  }) => {
    const { context, errors, page } = await boot(browser, {
      never: [part.command],
      second: true,
    });
    // The session lists are read once Luca's own chat is known.
    if (part.settle) await settle(page);
    const line = page.locator(".pf-home-base-failed", { hasText: part.words });
    await expect(line).toBeVisible({ timeout: 15_000 });
    const lineAt = await page.evaluate(() => performance.now());
    const opened = await homeOpened(page);
    await expect(line).toHaveText(`${part.words} Try again`);
    const asked = await pressWhileSilent(page, line, part.command);
    // Still silent: the line stays, and can be pressed again.
    await expect(line).toBeVisible();
    await answerNow(page, [part.command]);
    await expect(line).toHaveCount(0, { timeout: 15_000 });
    await expect(part.filled(page)).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(500);
    const focus = await whereFocusIs(page);
    const left = await page
      .locator("[data-part='left-off']")
      .evaluate((el) => (el as HTMLElement).innerText)
      .catch(() => null);
    measure(`wp69r6-silent-${part.command.replace(/\W+/g, "-")}`, {
      asked,
      focus,
      left,
      lineAfterOpened: opened === null ? null : Math.round(lineAt - opened),
    });
    expect(opened).not.toBeNull();
    expect(lineAt - (opened ?? 0)).toBeGreaterThanOrEqual(7900);
    expect(asked).toBeGreaterThanOrEqual(1);
    if (part.focus.bar) expect(focus.bar).toBe(true);
    else {
      expect(focus.section).toBe(part.focus.section);
      expect(focus.row).toBe(part.focus.row);
    }
    expect(errors).toEqual([]);
    await context.close();
  });

test("WP-69 round 6: Luca not set up: the session lists are never read, and no line comes for them in twenty seconds", async ({
  browser,
}) => {
  const commands = [
    "list_harness_sessions claude_code",
    "list_harness_sessions codex",
  ];
  const { context, errors, page } = await boot(browser, {
    // Luca is there, but not as Polyphonic's own Luca.
    agents: AGENTS.map((agent) =>
      agent.pubkey === LUCA
        ? { name: agent.name, pubkey: agent.pubkey, status: agent.status }
        : agent,
    ),
    never: commands,
    second: true,
  });
  // Its chat opened as the harness tests do: with Luca set up, this is what
  // has the session lists read.
  await settle(page);
  await expect(page.locator("[data-place='conversation']").first()).toBeVisible(
    { timeout: 15_000 },
  );
  const opened = await homeOpened(page);
  await page.waitForTimeout(20_000);
  const waited = await page.evaluate(() => performance.now());
  const lines = await page
    .locator(".pf-home-base-failed")
    .evaluateAll((all) => all.map((el) => el.textContent));
  const reads = await Promise.all(
    commands.map((command) => timesRead(page, command)),
  );
  measure("wp69r6-never-asked", {
    lines,
    reads,
    waitedAfterOpened: opened === null ? null : Math.round(waited - opened),
  });
  expect(waited - (opened ?? waited)).toBeGreaterThanOrEqual(20_000);
  expect(reads).toEqual([0, 0]);
  expect(lines.filter((text) => /sessions/.test(text ?? ""))).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 6: a conversation list that answers by itself at ten seconds: its line at eight, gone at ten, the part drawn", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    never: ["get_channels"],
    second: true,
  });
  const line = page.locator(".pf-home-base-failed", {
    hasText: "Conversations could not be loaded.",
  });
  await expect(line).toBeVisible({ timeout: 15_000 });
  const lineAt = await page.evaluate(() => performance.now());
  const opened = (await homeOpened(page)) ?? lineAt;
  // It answers by itself, ten seconds after Home opened: no Try again.
  const wait = opened + 10_000 - (await page.evaluate(() => performance.now()));
  if (wait > 0) await page.waitForTimeout(wait);
  const answeredAt = await page.evaluate(() => performance.now());
  await answerNow(page, ["get_channels"]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  const goneAt = await page.evaluate(() => performance.now());
  await expect(
    page.locator("[data-place='conversation']").first(),
  ).toBeVisible();
  measure("wp69r6-late-answer", {
    answeredAfterOpened: Math.round(answeredAt - opened),
    goneAfterOpened: Math.round(goneAt - opened),
    lineAfterOpened: Math.round(lineAt - opened),
  });
  expect(lineAt - opened).toBeGreaterThanOrEqual(7900);
  expect(lineAt - opened).toBeLessThan(10_000);
  expect(answeredAt - opened).toBeGreaterThanOrEqual(10_000);
  expect(goneAt - answeredAt).toBeLessThan(2000);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69 round 6: the still: Home with Where you left off's line showing (1280, dark)", async ({
  browser,
}) => {
  const { context, errors, page } = await boot(browser, {
    never: ["get_channels"],
  });
  const line = page.locator(".pf-home-base-failed", {
    hasText: "Conversations could not be loaded.",
  });
  await expect(line).toBeVisible({ timeout: 15_000 });
  // Where you left off in view, its line clear of the message bar.
  await page
    .locator("[data-part='left-off']")
    .evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.mouse.move(2, 790);
  await waitForAnimations(page);
  measure(
    "wp69r6-still",
    await still(
      page,
      path.join(SHOTS, "wp69r6-left-off-not-loaded-1280-dark.png"),
    ),
  );
  expect(errors).toEqual([]);
  await context.close();
});

/* ── WP-70: Home takes the middle of the page ─────────────────────────── */

/** The windows WP-70 is judged at, widest first: Riley's own window, then
 *  three more. */
const WP70_SIZES = [
  [3900, 1243],
  [2560, 1200],
  [1600, 1000],
  [1280, 800],
] as const;

/** Which build a WP-70 comparison is keeping pictures from: `before` (a
 *  build of 6fdba7989), `release` (a build of the release), or none, this
 *  build, which compares against what they kept. A phase's run names its
 *  build's commit in HOME_BASE_COMMIT, and a picture kept from any other
 *  build is refused. */
const WP70_PHASE = process.env.WP70_PHASE ?? "";
const WP70_FROM: Record<string, string> = {
  before: "6fdba7989",
  release: RELEASE,
};

/** Where Home's column, the bar's message box and the bar's heading sit, and
 *  whether anything scrolls sideways (WP-70). Text edges are the text's own,
 *  from a range over it. */
const wp70Geometry = (page: Page) =>
  page.evaluate(() => {
    const round = (n: number) => Math.round(n * 100) / 100;
    const rect = (el: Element | null | undefined) => {
      const r = el?.getBoundingClientRect();
      return r
        ? {
            centre: round(r.left + r.width / 2),
            left: round(r.left),
            right: round(r.right),
            width: round(r.width),
          }
        : null;
    };
    const text = (el: Element | null | undefined) => {
      if (!el) return null;
      const range = document.createRange();
      range.selectNodeContents(el);
      const r = range.getBoundingClientRect();
      return { left: round(r.left), right: round(r.right) };
    };
    const scroll = document.querySelector<HTMLElement>(".pf-home-scroll");
    const heading = document.querySelector(".pf-home-dock-heading");
    const doc = document.documentElement;
    return {
      box: rect(
        document.querySelector(
          ".pf-home-composer [data-testid='message-composer']",
        ),
      ),
      change: text(
        document.querySelector(".pf-home-base-headline > .pf-home-base-quiet"),
      ),
      column: rect(document.querySelector(".pf-home-base")),
      day: text(document.querySelector(".pf-home-base-day")),
      luca: text(heading?.querySelector(":scope > span")),
      main: rect(document.querySelector(".pf-home-main")),
      open: text(heading?.querySelector(":scope > button")),
      pane: rect(document.querySelector(".pf-home-luca")),
      scroll: scroll
        ? {
            ...rect(scroll),
            clientWidth: scroll.clientWidth,
            scrollWidth: scroll.scrollWidth,
          }
        : null,
      sideways: {
        page: doc.scrollWidth > doc.clientWidth,
        body: document.body.scrollWidth > document.body.clientWidth,
        scroll: scroll ? scroll.scrollWidth > scroll.clientWidth : null,
      },
    };
  });

/** Home on its quick day: three places, Earlier, the On this Mac line. */
async function wp70QuickDay(page: Page) {
  await settle(page);
  await expect(page.locator("[data-place='session']").first()).toBeVisible();
  await expect(page.locator(".pf-home-base-mac").first()).toBeVisible();
  await page.mouse.move(1, 1);
  await waitForAnimations(page);
  await page.waitForTimeout(300);
}

/** A picture kept for a WP-70 comparison, by this build's phase, with the
 *  agents' growing marks masked (they grow afresh each time). */
async function wp70Keep(
  page: Page,
  name: string,
  target?: Locator,
  also: Locator[] = [],
) {
  const mask = [...also];
  for (const canvas of await page.locator("canvas").all()) {
    const box = await canvas.boundingBox();
    if (box && box.width < 200 && box.height < 200) mask.push(canvas);
  }
  const file = path.join(PROOF, `wp70-${name}-${WP70_PHASE || "ours"}.png`);
  mkdirSync(PROOF, { recursive: true });
  const options = {
    animations: "disabled" as const,
    caret: "hide" as const,
    mask,
    path: file,
  };
  if (target) await target.screenshot(options);
  else await page.screenshot(options);
  const masks = [];
  for (const canvas of mask) {
    const box = await canvas.boundingBox();
    if (box) masks.push([box.x, box.y, box.x + box.width, box.y + box.height]);
  }
  if (WP70_PHASE)
    keepBase(`wp70-${name}-${WP70_PHASE}`, { masks, picture: sha(file) });
  return { file, masks };
}

/** How many pixels of this build's picture differ from the one kept from
 *  `phase`, counted in the page, and where, by 40-pixel cell. Fails when
 *  either picture is missing, or the kept one is not from `phase`'s build. */
async function wp70Differ(page: Page, name: string, phase: string) {
  const theirs = path.join(PROOF, `wp70-${name}-${phase}.png`);
  const ours = path.join(PROOF, `wp70-${name}-ours.png`);
  const kept = readBase<{ picture: string }>(
    `wp70-${name}-${phase}`,
    WP70_FROM[phase],
  );
  if (!existsSync(theirs) || sha(theirs) !== kept.picture)
    throw new Error(`${theirs} is not the picture kept from ${phase}.`);
  if (!existsSync(ours)) throw new Error(`${ours} was not kept.`);
  if (sha(theirs) === sha(ours)) return { differing: 0, same: true };
  return page.evaluate(
    async ({ a, b }) => {
      const load = async (src: string) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const pen = canvas.getContext("2d") as CanvasRenderingContext2D;
        pen.drawImage(image, 0, 0);
        return pen.getImageData(0, 0, canvas.width, canvas.height);
      };
      const [x, y] = await Promise.all([load(a), load(b)]);
      if (x.width !== y.width || x.height !== y.height)
        return {
          differing: -1,
          same: false,
          sizes: [
            [x.width, x.height],
            [y.width, y.height],
          ],
        };
      let differing = 0;
      const cells = new Map<string, number[]>();
      for (let k = 0; k < x.data.length; k += 4)
        if (
          x.data[k] !== y.data[k] ||
          x.data[k + 1] !== y.data[k + 1] ||
          x.data[k + 2] !== y.data[k + 2] ||
          x.data[k + 3] !== y.data[k + 3]
        ) {
          differing += 1;
          const px = (k / 4) % x.width;
          const py = Math.floor(k / 4 / x.width);
          const key = `${Math.floor(px / 40)},${Math.floor(py / 40)}`;
          const cell = cells.get(key) ?? [0, px, py, px, py];
          cell[0] += 1;
          cell[1] = Math.min(cell[1], px);
          cell[2] = Math.min(cell[2], py);
          cell[3] = Math.max(cell[3], px);
          cell[4] = Math.max(cell[4], py);
          cells.set(key, cell);
        }
      // Each cell's count and the box its differing pixels lie in.
      const where = [...cells.values()].map(([count, ...box]) => ({
        box,
        count,
      }));
      return { differing, same: false, where };
    },
    {
      a: `data:image/png;base64,${readFileSync(theirs).toString("base64")}`,
      b: `data:image/png;base64,${readFileSync(ours).toString("base64")}`,
    },
  );
}

test("WP-70: one axis and one measure at four widths: the column and the message box share a centre, the bar's heading takes the column's two text edges", async ({
  browser,
}) => {
  test.skip(WP70_PHASE !== "", "kept only by this build");
  const seen: Record<string, unknown> = {};
  for (const [width, height] of WP70_SIZES) {
    const { context, errors, page } = await boot(browser, {
      height,
      scale: 1,
      width,
    });
    await wp70QuickDay(page);
    const at = await wp70Geometry(page);
    seen[`${width}x${height}`] = at;
    if (width === 3900 || width === 1280)
      await still(page, path.join(SHOTS, `wp70-${width}-dark.png`));
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("wp70-one-axis", seen);
  for (const [width, height] of WP70_SIZES) {
    const at = seen[`${width}x${height}`] as Awaited<
      ReturnType<typeof wp70Geometry>
    >;
    const column = at.column ?? { centre: 0, left: 0, right: 0, width: 0 };
    expect(Math.abs(column.centre - (at.box?.centre ?? 0))).toBeLessThanOrEqual(
      0.5,
    );
    expect(column.width).toBe(720);
    expect(
      Math.abs((at.luca?.left ?? 0) - (at.day?.left ?? 0)),
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs((at.open?.right ?? 0) - (at.change?.right ?? 0)),
    ).toBeLessThanOrEqual(0.5);
    expect(at.sideways).toEqual({ body: false, page: false, scroll: false });
  }
  // The same window in light, for the file.
  const { context, page } = await boot(browser, {
    height: 1243,
    mode: "light",
    scale: 1,
    width: 3900,
  });
  await wp70QuickDay(page);
  await still(page, path.join(SHOTS, "wp70-3900-light.png"));
  await context.close();
});

test("WP-70: from 760 to 1400 wide, the column comes to the middle without a jump", async ({
  browser,
}) => {
  test.skip(WP70_PHASE !== "", "kept only by this build");
  const { context, errors, page } = await boot(browser, {
    height: 800,
    scale: 1,
    width: 760,
  });
  await wp70QuickDay(page);
  const steps: Array<{
    width: number;
    column: number;
    luca: number | null;
    box: number | null;
    scroll: number;
    sideways: unknown;
  }> = [];
  for (let width = 760; width <= 1400; width += 20) {
    await page.setViewportSize({ height: 800, width });
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    const at = await wp70Geometry(page);
    steps.push({
      box: at.box?.centre ?? null,
      column: at.column?.left ?? 0,
      luca: at.luca?.left ?? null,
      scroll: at.scroll?.left ?? 0,
      sideways: at.sideways,
      width,
    });
  }
  // How far the column's left edge moves each step on the page, and how far
  // within its scroll area: the shell moves the scroll area itself (the
  // chats rail comes in at 780, and the shell's own edges step at 820 and
  // 1320), which Home does not decide; Home decides where in that area the
  // column sits.
  const moves = steps
    .slice(1)
    .map((step, index) => Math.abs(step.column - steps[index].column));
  const within = steps
    .slice(1)
    .map((step, index) =>
      Math.abs(
        step.column - step.scroll - (steps[index].column - steps[index].scroll),
      ),
    );
  measure("wp70-no-jump", {
    largest: Math.max(...moves),
    largestWithin: Math.max(...within),
    moves,
    steps,
    within,
  });
  expect(Math.max(...within)).toBeLessThanOrEqual(10);
  for (const step of steps)
    expect(step.sideways, `${step.width}`).toEqual({
      body: false,
      page: false,
      scroll: false,
    });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-70: narrow windows, All work and Usage, and Luca's pane are as before, and with the pane open the column takes the middle of the room left", async ({
  browser,
}) => {
  test.skip(WP70_PHASE === "release", "kept from 6fdba7989 and this build");
  const results: Record<string, unknown> = {};
  const compare = async (page: Page, name: string) => {
    if (WP70_PHASE) return;
    results[name] = await wp70Differ(page, name, "before");
  };
  // Narrow: no room on both sides of the column.
  for (const [width, height] of [
    [760, 800],
    [390, 844],
  ] as const) {
    const { context, errors, page } = await boot(browser, {
      height,
      scale: 1,
      width,
    });
    await wp70QuickDay(page);
    await wp70Keep(page, `narrow-${width}`);
    if (!WP70_PHASE) results[`geometry-${width}`] = await wp70Geometry(page);
    await compare(page, `narrow-${width}`);
    expect(errors).toEqual([]);
    await context.close();
  }
  // All work and Usage, and Luca's pane, at 1280 and at Riley's window.
  for (const [width, height] of [
    [1280, 800],
    [3900, 1243],
  ] as const) {
    const { context, errors, page } = await boot(browser, {
      height,
      scale: 1,
      width,
    });
    await wp70QuickDay(page);
    const tabs = page.getByRole("navigation", { name: "Home sections" });
    for (const [tab, name] of [
      ["All work", "work"],
      ["Usage", "usage"],
    ] as const) {
      await tabs.getByRole("button", { name: tab }).click();
      await expect(page.getByTestId("home-base")).toHaveCount(0);
      await page.mouse.move(1, 1);
      await waitForAnimations(page);
      await page.waitForTimeout(300);
      await wp70Keep(page, `${name}-${width}`);
      await compare(page, `${name}-${width}`);
    }
    await tabs.getByRole("button", { name: "Overview" }).click();
    await expect(page.getByTestId("home-base")).toBeVisible();
    await page.getByRole("button", { name: "Open conversation" }).click();
    const pane = page.locator(".pf-home-luca");
    await expect(pane).toBeVisible();
    await page.mouse.move(1, 1);
    await waitForAnimations(page);
    await page.waitForTimeout(300);
    await wp70Keep(page, `pane-${width}`, pane);
    await compare(page, `pane-${width}`);
    if (!WP70_PHASE) {
      const at = await wp70Geometry(page);
      const room = {
        centre:
          Math.round(
            (((at.main?.left ?? 0) + (at.pane?.left ?? 0)) / 2) * 100,
          ) / 100,
        left: at.main?.left ?? 0,
        right: at.pane?.left ?? 0,
      };
      results[`pane-open-${width}`] = { at, room };
      expect(
        Math.abs((at.column?.centre ?? 0) - room.centre),
      ).toBeLessThanOrEqual(0.5);
      expect(at.sideways).toEqual({ body: false, page: false, scroll: false });
      if (width === 3900)
        await still(page, path.join(SHOTS, "wp70-3900-pane-dark.png"));
    }
    expect(errors).toEqual([]);
    await context.close();
  }
  if (WP70_PHASE) return;
  measure("wp70-as-before", results);
  for (const name of [
    "narrow-760",
    "narrow-390",
    "work-1280",
    "usage-1280",
    "pane-1280",
    "work-3900",
    "usage-3900",
    "pane-3900",
  ])
    expect(results[name], name).toEqual(
      expect.objectContaining({ differing: 0 }),
    );
});

test("WP-70: Home with the switch absent, at Riley's window, is the release's", async ({
  browser,
}) => {
  test.skip(WP70_PHASE === "before", "kept from the release and this build");
  const { context, errors, page } = await bootOff(
    browser,
    "/dashboard",
    (page) => expect(page.getByTestId("home-dashboard")).toBeVisible(),
    { scale: 1, size: { height: 1243, width: 3900 } },
  );
  await expect(page.getByTestId("home-base")).toHaveCount(0);
  // Masked as the ten switch-off views are: each agent's growing mark. And
  // here only, the Today chart by its own box: at 3900×1243 it differs
  // between runs of one build, on either build (the builder saw two release
  // runs differ by 210 pixels inside it; the independent check saw three
  // release runs identical and two runs of this build differ by 348), and a
  // run of this build identical to the release's exists.
  const chart = page.locator(".pf-home-timeline");
  await expect(chart).toBeVisible();
  const { masks } = await wp70Keep(page, "absent-3900", undefined, [chart]);
  const result = WP70_PHASE
    ? null
    : await wp70Differ(page, "absent-3900", "release");
  expect(errors).toEqual([]);
  await context.close();
  if (WP70_PHASE) return;
  // What differs outside the masks (inside them both pictures are the
  // mask's own colour).
  expect(
    result?.differing,
    "the two pictures are one size",
  ).toBeGreaterThanOrEqual(0);
  const where = (result && "where" in result ? result.where : []) as Array<{
    box: number[];
    count: number;
  }>;
  const outside = where.filter(
    ({ box: [left, top, right, bottom] }) =>
      !masks.some(
        ([x0, y0, x1, y1]) =>
          left >= x0 && right <= x1 && top >= y0 && bottom <= y1,
      ),
  );
  measure("wp70-absent", { masks, outside, result });
  expect(outside).toEqual([]);
});

test("WP-70: Luca's pane opening with motion: where the column is, frame by frame", async ({
  browser,
}) => {
  test.skip(WP70_PHASE !== "", "kept only by this build");
  const { context, errors, page } = await boot(browser, {
    height: 1000,
    motion: true,
    scale: 1,
    width: 1600,
  });
  await wp70QuickDay(page);
  // Each frame for 600 ms from the press: the pane's width, the room left of
  // it, and the column's centre.
  await page.evaluate(() => {
    const frames: Array<{
      at: number;
      column: number;
      pane: number;
      room: number;
    }> = [];
    (window as Window & { __WP70_FRAMES__?: unknown }).__WP70_FRAMES__ = frames;
    const start = performance.now();
    const tick = () => {
      const column = document
        .querySelector(".pf-home-base")
        ?.getBoundingClientRect();
      const main = document
        .querySelector(".pf-home-main")
        ?.getBoundingClientRect();
      const pane = document
        .querySelector(".pf-home-luca")
        ?.getBoundingClientRect();
      if (column && main)
        frames.push({
          at: Math.round(performance.now() - start),
          column: Math.round((column.left + column.width / 2) * 100) / 100,
          pane: Math.round((pane?.width ?? 0) * 100) / 100,
          room: Math.round((main.left + main.width / 2) * 100) / 100,
        });
      if (performance.now() - start < 600) requestAnimationFrame(tick);
    };
    document.addEventListener("click", () => requestAnimationFrame(tick), {
      capture: true,
      once: true,
    });
  });
  await page.getByRole("button", { name: "Open conversation" }).click();
  await page.waitForTimeout(900);
  const frames = (await page.evaluate(
    () => (window as Window & { __WP70_FRAMES__?: unknown }).__WP70_FRAMES__,
  )) as Array<{ at: number; column: number; pane: number; room: number }>;
  const widths = [...new Set(frames.map((frame) => frame.pane))];
  const apart = Math.max(
    ...frames.map((frame) => Math.abs(frame.column - frame.room)),
  );
  measure("wp70-pane-motion", { apart, frames, widths });
  // The column keeps the room's centre at every frame.
  expect(apart).toBeLessThanOrEqual(0.5);
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-70: inside the column: Now being edited, Earlier open, a wrapped row while you were away, a line that could not be loaded", async ({
  browser,
}) => {
  test.skip(WP70_PHASE !== "", "kept only by this build");
  const seen: Record<string, unknown> = {};
  for (const [width, height] of [
    [1280, 800],
    [3900, 1243],
    [1600, 1000],
  ] as const) {
    const fixture = awayFixture();
    const landing = fixture.tasks.find(
      (task) => task.taskId === "home-task-landing",
    );
    if (landing)
      landing.summary =
        "Check the landing copy for the Tidepool preview page, its two new screens, the beta sign-up form and every word of the email that goes out with it before Friday";
    const { context, errors, page } = await boot(browser, {
      fail: ["list_runtime_connection_status"],
      fixture,
      height,
      scale: 1,
      width,
    });
    await settle(page);
    await awayAndBack(page);
    const away = page.locator("[data-part='away']");
    await expect(away.locator(":scope > ul > li")).toHaveCount(3, {
      timeout: 15_000,
    });
    if (width === 1600) {
      await page.mouse.move(1, 1);
      await waitForAnimations(page);
      await still(page, path.join(SHOTS, "wp70-1600-away-dark.png"));
      expect(errors).toEqual([]);
      await context.close();
      continue;
    }
    await expect(
      page.locator(".pf-home-base-failed", {
        hasText: "The tools on this Mac could not be checked.",
      }),
    ).toBeVisible({ timeout: 15_000 });
    await page
      .getByRole("button", { name: "Earlier places you left off" })
      .click();
    await waitForAnimations(page);
    // Now being edited: measured while its field still has the focus (a
    // blur ends the editing).
    await page.locator("button.pf-home-base-now").click();
    await expect(page.locator("textarea.pf-home-base-now")).toBeFocused();
    const inside = await page.evaluate(() => {
      const column = document
        .querySelector(".pf-home-base")
        ?.getBoundingClientRect();
      if (!column) return null;
      const outside: string[] = [];
      let boxes = 0;
      for (const el of document.querySelectorAll(".pf-home-base *")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        boxes += 1;
        if (r.left < column.left - 8.5 || r.right > column.right + 8.5)
          outside.push(
            `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} ${Math.round(r.left)}–${Math.round(r.right)}`,
          );
      }
      // The wrapped row: the long one, on more than one line.
      const rows = [
        ...document.querySelectorAll("[data-part='away'] > ul > li"),
      ].map((li) => {
        const words = li.querySelector("span, p") ?? li;
        const lines = Math.round(
          li.getBoundingClientRect().height /
            Number.parseFloat(getComputedStyle(words).lineHeight || "20"),
        );
        return { height: Math.round(li.getBoundingClientRect().height), lines };
      });
      return {
        boxes,
        column: { left: column.left, right: column.right },
        editing: Boolean(document.querySelector("textarea.pf-home-base-now")),
        focus: `${document.activeElement?.tagName.toLowerCase()}.${String(document.activeElement?.className ?? "").slice(0, 40)}`,
        earlierOpen: !document.querySelector(
          "[aria-label='Earlier places you left off']",
        ),
        outside,
        rows,
      };
    });
    seen[`${width}`] = inside;
    measure("wp70-inside", seen);
    expect(inside?.editing).toBe(true);
    expect(inside?.outside).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("wp70-inside", seen);
});

test("WP-70: the junction at 1280, close up (3×)", async ({ browser }) => {
  test.skip(WP70_PHASE !== "", "kept only by this build");
  const { context, errors, page } = await boot(browser, {
    height: 800,
    scale: 3,
    width: 1280,
  });
  await wp70QuickDay(page);
  await page
    .locator(".pf-home-scroll")
    .evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await waitForAnimations(page);
  const at = await wp70Geometry(page);
  const dock = await page.locator(".pf-home-dock").boundingBox();
  if (!dock || !at.column || !at.box) throw new Error("No junction.");
  const left = Math.min(at.column.left, at.box.left) - 24;
  await page.screenshot({
    clip: { height: 220, width: 460, x: left, y: dock.y - 120 },
    path: path.join(SHOTS, "wp70-junction-3x.png"),
  });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-70 (report only): a chat's own column when a side panel opens beside it", async ({
  browser,
}) => {
  test.skip(WP70_PHASE !== "", "kept only by this build");
  const { context, page } = await boot(browser, {
    height: 1243,
    scale: 1,
    start: `/channels/${GENERAL}`,
    width: 3900,
  });
  // The chat's message box (its column's width), the timeline's own column,
  // and what was newly drawn beside them: every element with a test id that
  // was not drawn before, the widest of them its panel.
  const read = (earlier: string[] = []) =>
    page.evaluate((earlier) => {
      const box = (el: Element | null | undefined) => {
        const r = el?.getBoundingClientRect();
        return r && r.width > 0
          ? {
              centre: Math.round((r.left + r.width / 2) * 100) / 100,
              left: Math.round(r.left),
              width: Math.round(r.width),
            }
          : null;
      };
      const drawn = (selector: string) =>
        [...document.querySelectorAll(selector)].find(
          (el) => el.getBoundingClientRect().width > 0,
        );
      const shown = [...document.querySelectorAll("[data-testid]")].filter(
        (el) => el.getBoundingClientRect().width > 0,
      );
      const fresh = shown.filter(
        (el) => !earlier.includes(el.getAttribute("data-testid") ?? ""),
      );
      const widest = fresh.sort(
        (a, b) =>
          b.getBoundingClientRect().width - a.getBoundingClientRect().width,
      )[0];
      return {
        composer: box(drawn("main [data-testid='message-composer']")),
        fresh: fresh.map((el) => el.getAttribute("data-testid")).slice(0, 12),
        ids: shown.map((el) => el.getAttribute("data-testid") ?? ""),
        main: box(drawn("main")),
        panel: widest
          ? { id: widest.getAttribute("data-testid"), ...box(widest) }
          : null,
        timeline: box(drawn("main [data-testid='message-timeline']")),
      };
    }, earlier);
  let result: Record<string, unknown>;
  try {
    await expect(page.locator("main").getByTestId("message-input")).toBeVisible(
      { timeout: 15_000 },
    );
    await waitForAnimations(page);
    await page.waitForTimeout(400);
    const { ids, ...before } = await read();
    // The chat's side panel: its details, from the button on its bar. (A
    // thread opens in the chat's own place, not beside it.)
    await page.getByTestId("shell-lip-details").click();
    await expect(page.getByTestId("shell-lip-details")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await waitForAnimations(page);
    await page.waitForTimeout(600);
    const { ids: _shown, ...after } = await read(ids);
    result = { after, before };
  } catch (error) {
    result = {
      notRun: (error instanceof Error ? error.message : String(error))
        .split("\n")
        .slice(0, 8),
    };
  }
  measure("wp70-chat-panel", result);
  await context.close();
});

test("WP-69 round 3 (report only): Waiting on you's Try again on a list silent eight seconds", async ({
  browser,
}) => {
  const command = LISTS.permissions;
  const { context, errors, page } = await boot(browser, { never: [command] });
  await settle(page);
  const waiting = page.getByRole("region", { name: "Waiting on you" });
  const line = waiting.locator(".pf-home-base-failed");
  await expect(line).toBeVisible({ timeout: 15_000 });
  const asked = await pressWhileSilent(page, line, command);
  const stays = await line.isVisible();
  await answerNow(page, [command]);
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  measure("wp69r3-waiting-silent", { asked, stays });
  expect(errors).toEqual([]);
  await context.close();
});

test("WP-69: the keyboard walk, the widths, light and dark, and the inks of the time and the second line", async ({
  browser,
}) => {
  const seen: Record<string, unknown> = {};
  for (const mode of ["dark", "light"] as const)
    for (const width of [1280, 900, 800]) {
      const { context, errors, page } = await boot(browser, {
        fixture: awayFixture(),
        mode,
        width,
      });
      await settle(page);
      await awayAndBack(page);
      await expect(page.locator("[data-part='away'] > ul > li")).toHaveCount(
        3,
        { timeout: 15_000 },
      );
      await expect(
        page.locator("[data-part='away'] .pf-home-base-talk"),
      ).toHaveText(TALK);
      const measured = await page.evaluate(() => {
        const rgb = (value: string) =>
          (value.match(/[\d.]+/g) ?? []).map(Number);
        const luminance = (channels: number[]) =>
          channels
            .slice(0, 3)
            .map((value) => {
              const channel = value / 255;
              return channel <= 0.04045
                ? channel / 12.92
                : ((channel + 0.055) / 1.055) ** 2.4;
            })
            .reduce(
              (total, value, index) =>
                total + value * [0.2126, 0.7152, 0.0722][index],
              0,
            );
        const ratio = (a: string, b: string) => {
          const x = luminance(rgb(a));
          const y = luminance(rgb(b));
          return (
            Math.round(
              ((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100,
            ) / 100
          );
        };
        const ground = getComputedStyle(
          document.querySelector(".pf-dashboard") as Element,
        ).backgroundColor;
        const colour = (selector: string) => {
          const el = document.querySelector(
            `[data-testid='home-base'] [data-part='away'] ${selector}`,
          );
          return el ? getComputedStyle(el).color : ground;
        };
        const scroller = document.querySelector(".pf-home-scroll");
        const about = document.querySelector(
          "[data-part='away'] .pf-home-base-rest",
        ) as HTMLElement | null;
        const style = about ? getComputedStyle(about) : null;
        // The small second line, as Waiting on you draws it under an ask.
        const type = (el: Element | null) => {
          if (!el) return null;
          const look = getComputedStyle(el);
          return {
            color: look.color,
            fontSize: look.fontSize,
            lineHeight: look.lineHeight,
          };
        };
        const second = {
          away: type(about),
          talk: type(
            document.querySelector("[data-part='away'] .pf-home-base-talk"),
          ),
          waiting: type(
            document.querySelector(
              "[data-testid='home-base'] [data-part='waiting'] .luca-ask-extra",
            ),
          ),
        };
        return {
          about: ratio(colour(".pf-home-base-rest"), ground),
          second,
          talk: ratio(colour(".pf-home-base-talk"), ground),
          aboutCut: style
            ? `${style.whiteSpace} ${style.textOverflow} ${style.display}`
            : null,
          figures: getComputedStyle(
            document.querySelector(
              "[data-part='away'] .pf-home-base-time",
            ) as Element,
          ).fontVariantNumeric,
          sentence: ratio(colour(".pf-home-base-lead"), ground),
          sideways: {
            page:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
            scroll: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
          },
          since: ratio(colour("h2 > span"), ground),
          time: ratio(colour(".pf-home-base-time"), ground),
        };
      });
      seen[`${mode}-${width}`] = measured;
      expect(measured.sideways).toEqual({ page: 0, scroll: 0 });
      expect(measured.aboutCut).toBe("nowrap ellipsis block");
      // One style of second line on the page: the size and ink of Waiting
      // on you's.
      expect(measured.second.waiting).not.toBeNull();
      for (const line of [measured.second.away, measured.second.talk]) {
        expect(line?.fontSize).toBe(measured.second.waiting?.fontSize);
        expect(line?.color).toBe(measured.second.waiting?.color);
        expect(line?.lineHeight).toBe(measured.second.waiting?.lineHeight);
      }
      expect(measured.talk).toBeGreaterThanOrEqual(4.5);
      expect(measured.about).toBeGreaterThanOrEqual(4.5);
      if (mode === "dark" && width === 1280) {
        // Every stop in the column, in order, by what it says.
        await page.locator(".pf-home-base-day").click();
        const order: string[] = [];
        for (let step = 0; step < 40; step += 1) {
          await page.keyboard.press("Tab");
          const stop = await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            if (!el?.closest("[data-testid='home-base']")) return null;
            const part =
              el.closest<HTMLElement>("[data-part]")?.dataset.part ?? "top";
            return `${part}: ${
              el.getAttribute("aria-label") ??
              el.textContent?.replace(/\s+/g, " ").trim() ??
              ""
            }`;
          });
          if (stop === null) break;
          order.push(stop);
        }
        seen.order = order;
        const parts = order.map((stop) => stop.split(":")[0]);
        const firstAway = parts.indexOf("away");
        expect(firstAway).toBeGreaterThan(parts.lastIndexOf("waiting"));
        expect(parts.lastIndexOf("away")).toBeLessThan(
          parts.indexOf("left-off"),
        );
        // Three rows, then the line's two rooms.
        expect(parts.filter((part) => part === "away")).toHaveLength(5);
      }
      expect(errors).toEqual([]);
      await context.close();
    }
  measure("wp69-walk-widths-inks", seen);
});
