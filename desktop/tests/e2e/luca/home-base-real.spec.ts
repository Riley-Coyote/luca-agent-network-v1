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
  permission: ["Deny", "Once"],
  project: ["Create", "Not now"],
  proposal: ["Run", "Not now"],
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

type Boot = {
  agents?: typeof AGENTS;
  fixture?: HarnessDashboardFixture | null;
  height?: number;
  /** Commands whose answers are held back until this many ms after the
   *  page began: every call made before then answers then. */
  hold?: Record<string, number>;
  mode?: Mode;
  /** Others known from their profiles: people, and agents not on this Mac. */
  profiles?: {
    displayName: string | null;
    isAgent?: boolean;
    pubkey: string;
  }[];
  waiting?: Record<string, unknown>;
  width?: number;
};

async function boot(
  browser: Browser,
  {
    agents = AGENTS,
    fixture = harness(),
    height = 800,
    hold,
    mode = "dark",
    profiles,
    waiting = WAITING,
    width = 1280,
  }: Boot = {},
) {
  const context = await browser.newContext({
    colorScheme: mode,
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
    viewport: { width, height },
  });
  await context.clock.install({ time: CLOCK });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  if (hold)
    // The mock installs its invoke on this object (mockIPC); each call of a
    // held command answers once its time has come.
    await page.addInitScript((hold) => {
      type Invoke = (...call: unknown[]) => Promise<unknown>;
      let inner: Invoke = () => Promise.reject(new Error("No mock yet."));
      const internals = {};
      Object.defineProperty(internals, "invoke", {
        configurable: true,
        get:
          (): Invoke =>
          (command, ...rest) => {
            const wait = (hold[String(command)] ?? 0) - performance.now();
            const call = () => inner(command, ...rest);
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
    }, hold);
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
    await page.goto("/#/dashboard");
    await expect(page.getByTestId("home-base")).toBeVisible({
      timeout: 20_000,
    });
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
  expect(waiting.more).toEqual(["1 more in Activity"]);
  expect(waiting.rows.map((row) => [row.face, row.key])).toEqual([
    ["agent", ATLAS],
    ["agent", WREN],
    ["agent", LUCA],
    ["agent", LUCA],
    ["agent", LUCA],
  ]);
  expect(waiting.rows[0]?.text).toBe("Run the release scriptAtlas");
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
    ["Follow up in the engine pageSent to native app30m", ""],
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
      ["Once"],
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
  await expect(page.getByText("1 more in Activity")).toHaveCount(0);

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
    selected: await page
      .locator(".hws-session-row[aria-current='true'] .hws-session-project")
      .textContent(),
  };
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
  expect(shown.sections[0]?.more).toEqual(["7 more in Activity"]);
  expect(shown.sections[2]?.rows).toHaveLength(5);
  expect(shown.sections[2]?.more).toEqual(["6 more in All work"]);
  await page.getByRole("button", { name: "6 more in All work" }).click();
  await expect(
    page.getByRole("button", { name: "All work", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await page.getByRole("button", { name: "7 more in Activity" }).click();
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
  // late answer moves nothing above it.
  const { context, page } = await boot(browser, {
    hold: { list_runtime_connection_status: 2500 },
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
  const late = await boxes();
  const seen = await page.evaluate(
    () =>
      (window as Window & { __HOME_SEEN__?: Record<string, number> })
        .__HOME_SEEN__,
  );
  const arrival = {
    headlineAfterPage: Math.round((seen?.headline ?? -1) - (seen?.page ?? 0)),
    sentenceAfterPage: Math.round((seen?.sentence ?? 0) - (seen?.page ?? 0)),
    sectionAfterPage: Math.round((seen?.section ?? 0) - (seen?.page ?? 0)),
  };
  measure("real-arrival", { arrival, early, late, seen });
  // Now, the headline, is drawn with the page, before anything arrives.
  expect(arrival.headlineAfterPage).toBe(0);
  expect(arrival.sentenceAfterPage).toBeGreaterThanOrEqual(900);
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
    await row.getByRole("button", { name: "Once", exact: true }).focus();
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
  await top.getByRole("button", { name: "Once", exact: true }).click();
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

/** Run once against the release line's build with HOME_BASE_PHASE=base (it
 *  keeps what it sees), then against this build, which compares. */
const BASE_PHASE = process.env.HOME_BASE_PHASE === "base";

/** The app with Home's switch off, as the release line has it (the shell's
 *  frame on, no `home-base` override), the same records seeded, at one place. */
async function bootOff(
  browser: Browser,
  hash: string,
  ready: (page: Page) => Promise<void>,
) {
  const context = await browser.newContext({
    colorScheme: "dark",
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
    viewport: { width: 1280, height: 800 },
  });
  await context.clock.install({ time: CLOCK });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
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
      localStorage.setItem("buzz-theme", "vitesse-black");
      localStorage.setItem("buzz-follow-system", "false");
      (
        window as Window & { __BUZZ_E2E_HARNESS_DASHBOARD__?: unknown }
      ).__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
    },
    { fixture: harness(), key: FEATURE_OVERRIDES_STORAGE_KEY },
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

test("switch off: the rail, a chat with its task card, Home and Needs you are the release line's", async ({
  browser,
}) => {
  const views: Array<{
    name: string;
    hash: string;
    part: string;
    ready: (page: Page) => Promise<void>;
    shoot?: (page: Page) => Promise<Locator>;
    floatingDay?: string;
  }> = [
    {
      // The rail alone: Luca's empty chat beside it greets with a slow fade.
      name: "rail",
      hash: "/",
      part: "[data-shell-rail]",
      ready: async (page: Page) => {
        await expect(page.locator("[data-shell-rail]")).toBeVisible();
        await composerSettled(page);
      },
      shoot: async (page: Page) => page.locator("[data-shell-rail]"),
    },
    {
      name: "chat-task-card",
      hash: `/channels/${GENERAL}`,
      part: "main",
      ready: async (page: Page) => {
        await expect(
          page.getByTestId("conversation-activity-shelf"),
        ).toBeVisible();
        await composerSettled(page);
      },
      floatingDay: "Today",
    },
    {
      // The card alone, its running task's Stop brought into view.
      name: "task-card",
      hash: `/channels/${GENERAL}`,
      part: "[data-testid='conversation-activity-shelf']",
      ready: async (page: Page) => {
        await expect(
          page.getByTestId("conversation-activity-shelf"),
        ).toBeVisible();
        await composerSettled(page);
      },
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
    {
      name: "needs-you",
      hash: "/needs-you",
      part: "[data-testid='needs-you-card']",
      ready: (page: Page) =>
        expect(page.getByTestId("needs-you-card")).toBeVisible(),
    },
  ];
  const seen: Record<string, { picture: string; text: string }> = {};
  for (const view of views) {
    const { context, errors, page } = await bootOff(
      browser,
      view.hash,
      view.ready,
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
    const options = {
      animations: "disabled" as const,
      caret: "hide" as const,
      mask,
      path: file,
    };
    if (view.shoot) await (await view.shoot(page)).screenshot(options);
    else await page.screenshot(options);
    seen[view.name] = {
      picture: sha(file),
      text: await page
        .locator(view.part)
        .first()
        .evaluate((el) => (el as HTMLElement).innerText),
    };
    expect(errors, view.name).toEqual([]);
    await context.close();
  }
  const baseFile = path.join(PROOF, "switch-off-base.json");
  if (BASE_PHASE) {
    measure("switch-off-base", seen);
    return;
  }
  const base: typeof seen = existsSync(baseFile)
    ? JSON.parse(readFileSync(baseFile, "utf8"))
    : {};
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
    if (!base[name]) continue;
    expect
      .soft(textOf(name, seen[name]?.text), `${name} text`)
      .toBe(textOf(name, base[name]?.text));
    expect
      .soft(seen[name]?.picture, `${name} picture`)
      .toBe(base[name]?.picture);
  }
});
