import { mkdirSync, writeFileSync } from "node:fs";

import { expect, type Page, test } from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";
import {
  createHarnessDashboardFixture,
  HARNESS_FIXTURE_LUCA,
  type HarnessDashboardFixture,
} from "../../../src/testing/harnessDashboardFixture";

/**
 * WP-80 · the words and looks of a followed message.
 *
 * One mapping words every place a session's state shows. Made-up data only:
 * three Claude Code sessions Luca sent a message into (one needs an OK, one
 * works, one finished), a Codex chat it was delivered to, and Luca's own
 * task. The pictures are whole screens.
 */

const OUT =
  process.env.WP80_OUT ??
  "/private/tmp/claude-501/s/366937360359/scratchpad/map-dec4/wp80";
const WIDE = { width: 1311, height: 995 };
const NARROW = { width: 900, height: 995 };

const OWN = "wp80-own-task";
const ASK = "wp80-followed-ask";
const WORKING = "wp80-followed-working";
const DONE = "wp80-followed-done";
const CODEX = "wp80-followed-codex";
const ASK_SESSION = "wp80-session-release";
const WORKING_SESSION = "wp80-session-grid";
const DONE_SESSION = "wp80-session-digest";
const OWN_TITLE = "Check keyboard access across the settings pages";
const OLD_WORDS = ["working…", "✓ Done", "Working…", "Sent to native app"];

const READY_CLAUDE = {
  statusId: "claude",
  runtimeId: "claude_code",
  label: "Claude Code",
  executable: "/usr/local/bin/claude",
  version: null,
  readiness: "ready",
  authentication: "ready",
  lastVerifiedAt: "2026-12-04T16:00:00Z",
  reason: null,
};

type Fixture = HarnessDashboardFixture;
type Task = Fixture["tasks"][number];

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const errorsByPage = new WeakMap<Page, string[]>();

test.use({ trace: "off", video: "off" });

test.beforeAll(() => mkdirSync(OUT, { recursive: true }));

test.afterEach(async ({ page }, info) => {
  const errors = errorsByPage.get(page) ?? [];
  writeFileSync(
    `${OUT}/console-${info.title.replace(/[^a-z0-9]+/gi, "-").slice(0, 80)}.json`,
    JSON.stringify(errors, null, 2),
  );
  expect(errors).toEqual([]);
});

function record(name: string, value: unknown) {
  writeFileSync(`${OUT}/${name}.json`, JSON.stringify(value, null, 2));
}

/** The story every test starts from (made-up names and times). */
function story(fixture: Fixture) {
  const [base] = fixture.tasks;
  const session = fixture.lists.claude_code.sessions[0];
  if (!base || !session) throw new Error("The fixture is missing a part.");
  const followed = (
    taskId: string,
    targetLabel: string,
    targetSessionRef: string | null,
    started: number,
    nativeProgress: Task["nativeProgress"],
  ): Task => ({
    ...base,
    taskId,
    summary: `Pass the note to ${targetLabel}`,
    operation: "send_message",
    controlOwner: "native_app",
    state: "awaiting_native",
    targetLabel,
    targetSessionRef,
    currentStep: null,
    startedAt: minutesAgo(started),
    updatedAt: minutesAgo(started - 1),
    nativeProgress,
    nativeFollowEnded: undefined,
  });
  fixture.tasks = [
    {
      ...base,
      taskId: OWN,
      summary: OWN_TITLE,
      workingFolder: "/synthetic/harness/polyphonic",
      startedAt: minutesAgo(12),
      updatedAt: minutesAgo(1),
    },
    followed(ASK, "Release notes", ASK_SESSION, 20, {
      step: "needs_you",
      needsYouKind: "permission",
      at: Date.now() - 2 * 60_000,
    }),
    followed(WORKING, "Landing page grid", WORKING_SESSION, 30, {
      step: "working",
      at: Date.now() - 3 * 60_000,
    }),
    followed(DONE, "Weekly digest", DONE_SESSION, 60, {
      step: "finished",
      at: Date.now() - 50 * 60_000,
    }),
    {
      ...followed(CODEX, "Codex session 0a1b2c3d", null, 5, undefined),
      runtimeFamily: "codex",
      providerSessionId: "7c2b8f1e-3a44-4b6d-9e21-5f0a1c2d3e4f",
    },
  ];
  const listed = (
    sessionId: string,
    title: string,
    latestTaskId: string,
    extra: Partial<typeof session>,
  ) => ({
    ...session,
    selectionKey: `stable-${sessionId}`,
    sessionId,
    title,
    titled: true,
    workspace: "polyphonic",
    workingFolder: "/synthetic/harness/polyphonic",
    latestTaskId,
    updatedAt: minutesAgo(2),
    ...extra,
  });
  fixture.lists.claude_code.sessions = [
    listed(ASK_SESSION, "Release notes", ASK, {
      activity: "needs_you",
      needsYouKind: "permission",
    }),
    listed(WORKING_SESSION, "Landing page grid", WORKING, {
      activity: "working",
    }),
    listed(DONE_SESSION, "Weekly digest", DONE, {
      liveState: "saved",
      routing: "saved_claude",
      canSend: false,
      canContinue: true,
      activity: undefined,
      updatedAt: minutesAgo(50),
    }),
  ];
  for (const [id, title, text] of [
    [ASK_SESSION, "Release notes", "Edit the release notes to one screen."],
    [
      WORKING_SESSION,
      "Landing page grid",
      "Move the landing page to the grid.",
    ],
    [DONE_SESSION, "Weekly digest", "Write this week's digest."],
  ])
    fixture.transcripts[id] = {
      sessionId: id,
      title,
      messages: [{ role: "user", text }],
      truncated: false,
      usage: null,
    };
  fixture.connections = [READY_CLAUDE];
}

/** The app with the story loaded, its tasks in Luca's own chat; returns
 *  that chat's id. */
async function boot(
  page: Page,
  scheme: "dark" | "light",
  { frame = true }: { frame?: boolean } = {},
) {
  const errors: string[] = [];
  errorsByPage.set(page, errors);
  page.on("pageerror", (error) => errors.push(`pageerror ${error.message}`));
  page.on("console", (message) => {
    if (message.text().includes("GL Driver Message")) return;
    if (message.type() === "error")
      errors.push(`error ${message.text().slice(0, 300)}`);
  });
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  const fixture = createHarnessDashboardFixture();
  story(fixture);
  await page.addInitScript(
    ({ fixture, frame, key }) => {
      window.__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
      localStorage.setItem(key, JSON.stringify({ "shell-frame": frame }));
    },
    { fixture, frame, key: FEATURE_OVERRIDES_STORAGE_KEY },
  );
  await installMockBridge(page, {
    managedAgents: [
      {
        pubkey: HARNESS_FIXTURE_LUCA,
        name: "Luca",
        personaId: "builtin:fizz",
        status: "running",
        channelNames: ["general"],
      },
    ],
  });
  await page.goto("/#/dashboard");
  await expect(page.getByTestId("home-dashboard")).toBeVisible();
  const chat = await page.evaluate(async (pubkey) => {
    const runtime = window as typeof window & {
      __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: (
        command: string,
        input: unknown,
      ) => Promise<unknown>;
      __BUZZ_E2E_QUERY_CLIENT__?: {
        invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
      };
      __BUZZ_E2E_EMIT_TAURI_EVENT__?: (name: string, payload: unknown) => void;
    };
    const dm = (await runtime.__BUZZ_E2E_INVOKE_MOCK_COMMAND__?.("open_dm", {
      pubkeys: [pubkey],
    })) as { id?: string } | undefined;
    const id = dm?.id ?? "";
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (!id || !fixture) throw new Error("Luca's chat could not be opened.");
    // The story's work is Luca's, in Luca's own chat.
    for (const task of fixture.tasks) {
      task.conversationId = id;
      runtime.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task", task);
    }
    await runtime.__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries({
      queryKey: ["channels"],
    });
    return id;
  }, HARNESS_FIXTURE_LUCA);
  const toggle = page.getByRole("button", {
    name: `Switch to ${scheme} appearance`,
    exact: true,
  });
  if (await toggle.count()) await toggle.click();
  return chat;
}

/** Puts the session's own app and the task into a new state, as the host
 *  would report them. */
async function change(
  page: Page,
  taskId: string,
  patch: Partial<Task>,
  session?: { id: string; patch: Record<string, unknown> },
) {
  await page.evaluate(
    ({ taskId, patch, session }) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      const task = fixture?.tasks.find((each) => each.taskId === taskId);
      if (!fixture || !task) throw new Error(`No task ${taskId}.`);
      Object.assign(task, patch, { updatedAt: new Date().toISOString() });
      if (session) {
        const listed = fixture.lists.claude_code.sessions.find(
          (each) => each.sessionId === session.id,
        );
        if (listed) Object.assign(listed, session.patch);
      }
      (
        window as unknown as {
          __BUZZ_E2E_EMIT_TAURI_EVENT__?: (n: string, p: unknown) => void;
        }
      ).__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task", task);
    },
    { taskId, patch, session },
  );
}

/** An OK waiting in Luca's chat for its own task (or none). */
async function approvals(page: Page, conversations: string[]) {
  await page.evaluate(
    ({ conversations, luca }) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (!fixture) return;
      fixture.permissions = conversations.map((conversation, index) => ({
        pendingId: `wp80-approval-${index}`,
        request: {
          protocol: "luca.managed.permission.v1",
          resident_pubkey: luca,
          conversation_id: conversation,
          session_epoch: 1,
          turn_id: `wp80-turn-${index}`,
          acp_request_id: `wp80-acp-${index}`,
          title: "Edit settings.json",
          options: [
            { option_id: "allow", name: "Allow", kind: "allow_once" },
            { option_id: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      }));
      (
        window as unknown as {
          __BUZZ_E2E_EMIT_TAURI_EVENT__?: (n: string, p: unknown) => void;
        }
      ).__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-permission-pending", {});
    },
    { conversations, luca: HARNESS_FIXTURE_LUCA },
  );
}

async function openApp(page: Page) {
  await page.evaluate(() => {
    window.location.hash = "/apps/claude";
  });
  const workspace = page.getByTestId("harness-workspace");
  await expect(workspace).toBeVisible();
  return workspace;
}

async function openChat(page: Page, chat: string) {
  await page.evaluate((id) => {
    window.location.hash = `/channels/${id}`;
  }, chat);
  await expect(page.getByTestId("message-input")).toBeVisible({
    timeout: 30_000,
  });
}

function listRow(page: Page, title: string) {
  return page
    .locator(".hws-catalogue")
    .getByRole("button", { name: new RegExp(title) });
}

function railTag(page: Page, taskId: string) {
  return page.getByTestId(`rail-side-tag-task:${taskId}`);
}

/** Where each work row's parts sit in the stack: the tag's words, its mark,
 *  the buttons' right edge. One grid means one x for each. */
async function stackEdges(page: Page) {
  return page
    .locator('[data-testid^="handoff-row-"], [data-testid^="own-task-row-"]')
    .evaluateAll((rows) =>
      rows.map((row) => {
        const tag = row.querySelector(".luca-handoff-item__word");
        const text = tag?.querySelector(".luca-followed-tag__text");
        const actions = row.querySelector(".luca-handoff-item__actions");
        const mark = tag ? getComputedStyle(tag, "::before").content : "none";
        return {
          id: row.getAttribute("data-testid"),
          tag: tag
            ? Math.round(tag.getBoundingClientRect().left * 10) / 10
            : null,
          text: text
            ? Math.round(text.getBoundingClientRect().left * 10) / 10
            : null,
          marked: mark !== "none" && mark !== "normal",
          actionsRight: actions
            ? Math.round(actions.getBoundingClientRect().right * 10) / 10
            : null,
        };
      }),
    );
}

/** Every work row's name and tag size, against the root size: the name at
 *  text-base, the tag at text-xs, in each place a row is drawn. */
async function rowType(page: Page) {
  return page
    .locator('[data-testid^="handoff-row-"], [data-testid^="own-task-row-"]')
    .evaluateAll((rows) => {
      const rem = Number.parseFloat(
        getComputedStyle(document.documentElement).fontSize,
      );
      const size = (element: Element | null) =>
        element
          ? Number.parseFloat(getComputedStyle(element).fontSize) / rem
          : null;
      return rows.map((row) => ({
        id: row.getAttribute("data-testid"),
        name: size(
          row.querySelector(
            ".luca-activity-item__label:not(.luca-followed-tag)",
          ),
        ),
        tag: size(row.querySelector(".luca-followed-tag")),
      }));
    });
}

const spread = (values: (number | null)[]) => {
  const known = values.filter((value): value is number => value !== null);
  return Math.max(...known) - Math.min(...known);
};

async function shot(page: Page, name: string) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  await page.mouse.move(2, 2);
  await waitForAnimations(page);
  await page.waitForTimeout(250);
  const path = `${OUT}/${name}.png`;
  await page.screenshot({ path });
  return path;
}

/** Which of the old words any visible text still says. */
async function oldWordsShown(page: Page) {
  return page.evaluate((words) => {
    const text = document.body.innerText;
    const css = [...document.querySelectorAll("*")].flatMap((element) => {
      const after = getComputedStyle(element, "::after").content;
      return after && after !== "none" && after !== "normal"
        ? [`${(element as HTMLElement).innerText}${after.replace(/"/g, "")}`]
        : [];
    });
    return words.filter(
      (word) => text.includes(word) || css.some((each) => each.includes(word)),
    );
  }, OLD_WORDS);
}

for (const scheme of ["dark", "light"] as const) {
  test(`first pictures, whole screens, ${scheme}`, async ({ page }) => {
    const chat = await boot(page, scheme);
    const shots: Record<string, string> = {};
    // The app page with the session needing an OK open, the rail beside it.
    const workspace = await openApp(page);
    await listRow(page, "Release notes").click();
    const line = workspace.getByTestId("harness-work-line");
    // Answering means going to Claude Code: the foot line says where.
    await expect(line).toHaveText("Needs your OK in Claude Code");
    // The rail's one short word.
    await expect(railTag(page, ASK)).toHaveText("Needs you");
    const railRoom: Record<string, unknown> = {};
    for (const [size, label] of [
      [WIDE, "1311"],
      [NARROW, "900"],
    ] as const) {
      await page.setViewportSize(size);
      // The name keeps at least half its row.
      const room = await page
        .getByTestId(`rail-side-task:${ASK}`)
        .evaluate((row) => {
          const title = row.querySelector(".luca-rail-session-title");
          const style = getComputedStyle(row);
          const inner =
            row.clientWidth -
            Number.parseFloat(style.paddingLeft) -
            Number.parseFloat(style.paddingRight);
          return {
            title: title?.getBoundingClientRect().width ?? 0,
            inner,
          };
        });
      railRoom[label] = room;
      expect(room.title).toBeGreaterThanOrEqual(room.inner / 2 - 0.5);
      shots[`app-${label}`] = await shot(
        page,
        `P1-app-page-needs-ok-${label}-${scheme}`,
      );
    }
    // Luca's conversation: the stack sorted, what needs you first.
    await page.setViewportSize(WIDE);
    await openChat(page, chat);
    const rows = page.locator(
      '[data-testid^="handoff-row-"], [data-testid^="own-task-row-"]',
    );
    await expect(rows).toHaveCount(5);
    const order = await rows.evaluateAll((each) =>
      each.map((row) => row.getAttribute("data-testid")),
    );
    expect(order).toEqual([
      `handoff-row-${ASK}`,
      `own-task-row-${OWN}`,
      `handoff-row-${WORKING}`,
      // On its way (Delivered) before the rest (round 2, ruling 7a).
      `handoff-row-${CODEX}`,
      `handoff-row-${DONE}`,
    ]);
    const edges: Record<string, unknown> = {};
    for (const [size, label] of [
      [WIDE, "1311"],
      [NARROW, "900"],
    ] as const) {
      await page.setViewportSize(size);
      // One grid: every tag's words on one left edge, the marks in their
      // own column, the buttons ending on one right edge.
      await expect
        .poll(async () => spread((await stackEdges(page)).map((e) => e.text)))
        .toBeLessThanOrEqual(1);
      const each = await stackEdges(page);
      edges[label] = each;
      expect(spread(each.map((e) => e.tag))).toBeLessThanOrEqual(1);
      expect(spread(each.map((e) => e.actionsRight))).toBeLessThanOrEqual(1);
      for (const row of await rowType(page))
        expect(row, String(row.id)).toMatchObject({ name: 1, tag: 0.75 });
      shots[`chat-${label}`] = await shot(
        page,
        `P2-luca-sorted-stack-${label}-${scheme}`,
      );
    }
    // Needs-you says where answering means going.
    await expect(
      page.getByTestId(`handoff-row-${ASK}`).locator(".luca-followed-tag"),
    ).toHaveText("Needs your OK in Claude Code");
    // Tones: only an ask is at weight 500; an ending is regular, its time
    // in the quieter ink.
    const tones = await page.evaluate(
      ([ask, done]) => {
        const tag = (id: string) =>
          document.querySelector(
            `[data-testid="handoff-row-${id}"] .luca-followed-tag`,
          );
        const askTag = tag(ask);
        const doneTag = tag(done);
        const time = doneTag?.querySelector(".luca-followed-tag__time");
        return {
          askWeight: askTag ? getComputedStyle(askTag).fontWeight : null,
          doneWeight: doneTag ? getComputedStyle(doneTag).fontWeight : null,
          doneColor: doneTag ? getComputedStyle(doneTag).color : null,
          timeColor: time ? getComputedStyle(time).color : null,
        };
      },
      [ASK, DONE],
    );
    expect(tones.askWeight).toBe("500");
    expect(tones.doneWeight).toBe("400");
    expect(tones.timeColor).not.toBeNull();
    expect(tones.timeColor).not.toBe(tones.doneColor);
    // Never the bare app name beside the app's mark.
    const codexName = page.getByTestId(`handoff-name-${CODEX}`);
    await expect(codexName).not.toHaveText("Codex");
    record(`first-pictures-${scheme}`, {
      order,
      shots,
      edges,
      railRoom,
      tones,
      codexName: await codexName.innerText(),
    });
  });
}

test("every row state says the mapping's tag, with its tone", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  await openChat(page, chat);
  const tag = (taskId: string) =>
    page.getByTestId(`handoff-row-${taskId}`).locator(".luca-followed-tag");
  const seen: Record<string, { text: string; tone: string | null }> = {};
  const states: [string, Partial<Task>, string | RegExp, string][] = [
    [
      "sending",
      { state: "queued", nativeProgress: undefined },
      "Sending…",
      "calm",
    ],
    [
      "delivered",
      { state: "awaiting_native", nativeProgress: undefined },
      "Delivered",
      "calm",
    ],
    [
      "picked-up",
      { nativeProgress: { step: "picked_up", at: Date.now() } },
      "Picked up",
      "calm",
    ],
    [
      "working",
      { nativeProgress: { step: "working", at: Date.now() } },
      "Working",
      "calm",
    ],
    [
      "question",
      {
        nativeProgress: {
          step: "needs_you",
          needsYouKind: "question",
          at: Date.now(),
        },
      },
      "Has a question in Claude Code",
      "asks",
    ],
    [
      "permission",
      {
        nativeProgress: {
          step: "needs_you",
          needsYouKind: "permission",
          at: Date.now(),
        },
      },
      "Needs your OK in Claude Code",
      "asks",
    ],
    [
      "other",
      {
        nativeProgress: {
          step: "needs_you",
          needsYouKind: "other",
          at: Date.now(),
        },
      },
      "Needs you in Claude Code",
      "asks",
    ],
    [
      "stopped",
      { nativeProgress: { step: "interrupted", at: Date.now() } },
      "Stopped in Claude Code",
      "unsure",
    ],
    [
      "error",
      { nativeProgress: { step: "failed", at: Date.now() } },
      "Hit an error",
      "failed",
    ],
    [
      "finished",
      { nativeProgress: { step: "finished", at: Date.now() } },
      /^Finished · \d{1,2}:\d{2} (am|pm)$/,
      "done",
    ],
    [
      "no-news",
      {
        nativeProgress: { step: "working", at: Date.now() },
        nativeFollowEnded: "stopped_after_a_day",
      },
      "Working · no news for a day",
      "unsure",
    ],
    [
      "cannot-follow",
      {
        nativeProgress: undefined,
        nativeFollowEnded: "could_never_be_followed",
      },
      "Delivered · can't follow it",
      "calm",
    ],
    [
      "lost-track",
      {
        nativeProgress: { step: "working", at: Date.now() },
        nativeFollowEnded: "lost_track",
      },
      "Working · lost track of it",
      "unsure",
    ],
    [
      "not-sure",
      {
        state: "interrupted",
        nativeProgress: undefined,
        nativeFollowEnded: undefined,
      },
      "Not sure it arrived",
      "unsure",
    ],
    [
      "not-delivered",
      { state: "failed", nativeProgress: undefined },
      "Not delivered",
      "failed",
    ],
  ];
  for (const [name, patch, text, tone] of states) {
    await change(page, WORKING, patch);
    const said = tag(WORKING).locator(".luca-followed-tag__text");
    await expect(said).toHaveText(text);
    await expect(tag(WORKING)).toHaveAttribute("data-tone", tone);
    // A ring or a filled dot is said to a screen reader too; nothing else.
    await expect(tag(WORKING).locator(".sr-only")).toHaveCount(
      tone === "unsure" || tone === "failed" ? 1 : 0,
    );
    seen[name] = {
      text: (await said.innerText()).trim(),
      tone: await tag(WORKING).getAttribute("data-tone"),
    };
    await shot(page, `R-row-${name}`);
  }
  // Claude Code has no proven way to bring a session forward: no Open.
  await expect(
    page.getByTestId(`handoff-row-${ASK}`).getByRole("button", {
      name: /^Open/,
    }),
  ).toHaveCount(0);
  await expect(
    page
      .getByTestId(`handoff-row-${CODEX}`)
      .getByRole("button", { name: /^Open\b.*\bin Codex$/ }),
  ).toHaveCount(1);
  record("row-states", seen);
});

test("agreement: needs you, in the same words everywhere at once; needs-you wins over working", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  // A followed message whose session needs an OK.
  const workspace = await openApp(page);
  const askRow = listRow(page, "Release notes");
  await askRow.click();
  const foot = workspace.getByTestId("harness-work-line");
  const said = {
    rail: await railTag(page, ASK).innerText(),
    list: await askRow.getByTestId("harness-session-word").innerText(),
    foot: await foot.innerText(),
  };
  // Luca's own task, working, then an OK in its chat: needs-you wins in
  // every place with room for one word (the N2 picture's fault).
  await expect(railTag(page, OWN)).toHaveText("Working");
  await approvals(page, [chat]);
  await expect(railTag(page, OWN)).toHaveText("Needs you");
  const ownRow = listRow(page, OWN_TITLE);
  await ownRow.click();
  await expect(foot).toHaveText(/^Needs your OK/);
  const own = {
    rail: await railTag(page, OWN).innerText(),
    list: await ownRow.getByTestId("harness-session-word").innerText(),
    foot: (await foot.locator(".luca-followed-tag").innerText()).trim(),
  };
  const appOld = await oldWordsShown(page);
  await openChat(page, chat);
  const conversation = {
    followed: await page
      .getByTestId(`handoff-row-${ASK}`)
      .locator(".luca-followed-tag")
      .innerText(),
    own: await page
      .getByTestId(`own-task-row-${OWN}`)
      .locator(".luca-followed-tag")
      .innerText(),
  };
  // Every place says the same state in the same tone; each in the form its
  // place takes (the mapping's): the rail and the list the one short word,
  // the foot line and the stack where answering means going.
  const stages = await page
    .locator(
      `[data-testid="handoff-row-${ASK}"] .luca-followed-tag, [data-testid="own-task-row-${OWN}"] .luca-followed-tag`,
    )
    .evaluateAll((tags) =>
      tags.map((tag) => [
        tag.getAttribute("data-followed-stage"),
        tag.getAttribute("data-tone"),
      ]),
    );
  const chatOld = await oldWordsShown(page);
  record("agreement-needs-you", {
    said,
    own,
    conversation,
    stages,
    appOld,
    chatOld,
  });
  expect(said).toEqual({
    rail: "Needs you",
    list: "Needs you",
    foot: "Needs your OK in Claude Code",
  });
  expect(own).toEqual({
    rail: "Needs you",
    list: "Needs you",
    foot: "Needs your OK",
  });
  // In the room's stack the OK is drawn as a card above, so Luca's own row
  // waits for it, calm, and never repeats its mark (WP-80b R3).
  expect(conversation).toEqual({
    followed: "Needs your OK in Claude Code",
    own: "Waiting for your OK",
  });
  expect(stages).toEqual([
    ["needs_you", "asks"],
    ["needs_you", "calm"],
  ]);
  expect(appOld).toEqual([]);
  expect(chatOld).toEqual([]);
});

test("agreement: finished says Finished everywhere, never Done", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  const at = new Date(Date.now() - 5 * 60_000).toISOString();
  await change(page, OWN, { state: "succeeded", completedAt: at });
  await change(page, ASK, {
    nativeProgress: { step: "finished", at: Date.parse(at) },
  });
  const workspace = await openApp(page);
  const ownRow = listRow(page, OWN_TITLE);
  await ownRow.click();
  const foot = workspace.getByTestId("harness-work-line");
  await expect(foot).toHaveText(/^Finished · /);
  const said = {
    rail: await railTag(page, OWN).innerText(),
    list: await ownRow.getByTestId("harness-session-word").innerText(),
    foot: await foot.innerText(),
  };
  const digestRow = listRow(page, "Weekly digest");
  await expect(digestRow).toBeVisible();
  const digest = await digestRow.evaluate((row) => ({
    word:
      row.querySelector("[data-testid='harness-session-word']")?.textContent ??
      null,
    group: row.closest("section")?.getAttribute("aria-label") ?? null,
  }));
  const appOld = await oldWordsShown(page);
  await openChat(page, chat);
  const conversation = await page
    .getByTestId(`handoff-row-${ASK}`)
    .locator(".luca-followed-tag")
    .innerText();
  const chatOld = await oldWordsShown(page);
  await page.evaluate(() => {
    window.location.hash = "/dashboard";
  });
  await expect(page.getByTestId("home-dashboard")).toBeVisible();
  const homeOld = await oldWordsShown(page);
  record("agreement-finished", {
    said,
    digest,
    conversation,
    appOld,
    chatOld,
    homeOld,
  });
  expect(said.rail).toBe("Finished");
  expect(said.list).toBe("Finished");
  // A followed message whose session ended takes the stack's words in the
  // app's list, and is no longer "Open now".
  expect(digest.word).toBe("Finished");
  expect(digest.group).toBe("Earlier");
  expect(said.foot).toBe(conversation);
  expect(conversation).toMatch(/^Finished · /);
  expect([...appOld, ...chatOld, ...homeOld]).toEqual([]);
  // A followed message that ended leaves the rail; its row keeps the ending.
  await expect(railTag(page, ASK)).toHaveCount(0);
});

test("one notification when a followed session starts needing you, and its click opens the row", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  // Somewhere else, so the conversation is not in view.
  await openApp(page);
  const shown = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            __BUZZ_E2E_NOTIFICATIONS__?: {
              title: string;
              body: string | null;
            }[];
          }
        ).__BUZZ_E2E_NOTIFICATIONS__ ?? [],
    );
  // What already needed you when the window read it never notifies.
  await page.waitForTimeout(1_500);
  expect(await shown()).toEqual([]);
  // The working session starts needing an OK: one notification, nothing
  // from the session's content.
  await change(page, WORKING, {
    nativeProgress: {
      step: "needs_you",
      needsYouKind: "permission",
      at: Date.now(),
    },
  });
  await expect.poll(shown).toEqual([
    {
      title: "Landing page grid needs your OK",
      body: "In Claude Code. Luca is following it.",
    },
  ]);
  // The same occurrence heard again: still one.
  await change(page, WORKING, {});
  await page.waitForTimeout(1_000);
  expect(await shown()).toHaveLength(1);
  // A need that is over before the window drew it never notifies: both
  // reports arrive in one turn, so the window never sees it needing you.
  await page.evaluate((taskId) => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    const task = fixture?.tasks.find((each) => each.taskId === taskId);
    if (!task) throw new Error(`No task ${taskId}.`);
    const emit = (
      window as unknown as {
        __BUZZ_E2E_EMIT_TAURI_EVENT__?: (n: string, p: unknown) => void;
      }
    ).__BUZZ_E2E_EMIT_TAURI_EVENT__;
    const at = Date.now();
    emit?.("luca://runtime-task", {
      ...task,
      nativeProgress: { step: "needs_you", needsYouKind: "question", at },
      updatedAt: new Date(at).toISOString(),
    });
    Object.assign(task, {
      nativeProgress: { step: "finished", at: at + 1 },
      updatedAt: new Date(at + 1).toISOString(),
    });
    emit?.("luca://runtime-task", { ...task });
  }, DONE);
  await page.waitForTimeout(1_500);
  const final = await shown();
  // Its click opens Luca's chat with the row in view.
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as {
            __BUZZ_E2E_CLICK_NOTIFICATION__?: (index: number) => boolean;
          }
        ).__BUZZ_E2E_CLICK_NOTIFICATION__?.(0) ?? false,
    ),
  ).toBe(true);
  await expect(page).toHaveURL(new RegExp(`channels/${chat}`));
  await expect(page.getByTestId(`handoff-row-${WORKING}`)).toBeInViewport();
  record("notifications", final);
  expect(final).toHaveLength(1);
});

test("a row's name opens its session's page here, by keyboard", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  await openChat(page, chat);
  const name = page.getByTestId(`handoff-name-${ASK}`);
  await expect(name).toHaveText("Release notes");
  await name.focus();
  await page.keyboard.press("Enter");
  // The Claude Code page, with that session open (the page may then write
  // its own selection into the address).
  await expect(page).toHaveURL(/#\/apps\/claude\?/);
  const workspace = page.getByTestId("harness-workspace");
  await expect(workspace).toBeVisible();
  await expect(
    workspace.getByTestId("harness-work-line").locator(".luca-followed-tag"),
  ).toHaveText("Needs your OK in Claude Code");
  record("name-opens-page", { url: page.url() });
  await shot(page, "N-name-opens-session-page-1311-dark");
});

for (const scheme of ["dark", "light"] as const)
  test(`Needs you: its own ask, then the followed session (${scheme})`, async ({
    page,
  }) => {
    const chat = await boot(page, scheme);
    await approvals(page, [chat]);
    await openChat(page, chat);
    // One set, counted once everywhere: the OK in Luca's chat and the
    // Claude Code session that needs an OK.
    await expect(
      page.getByTestId("shell-place-conversations-count"),
    ).toHaveText("2");
    await expect(page.getByTestId("rail-needs-you-count")).toHaveText("2");
    await page.getByTestId("rail-needs-you").getByRole("button").click();
    const card = page.getByTestId("needs-you-card");
    await expect(card).toBeVisible();
    const list = card.locator(".luca-place-plate");
    // Its own ask first, then the followed session, drawn as the stack
    // draws it, in the stack's words, with no answers of its own.
    const kinds = await list
      .locator(":scope > li")
      .evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-needs-kind")),
      );
    expect(kinds).toEqual(["permission", "followed"]);
    const followed = card.getByTestId(`needs-you-followed-${ASK}`);
    // One of the page's own items: the name in the own ask's title style,
    // who follows it under it, the ask where an own ask has its answers.
    await expect(followed.locator(".luca-place-row-title")).toHaveText(
      "Release notes",
    );
    await expect(followed.locator(".luca-place-row-summary")).toHaveText(
      / · Luca is following it$/,
    );
    await expect(followed.locator(".luca-place-row-note")).not.toBeEmpty();
    await expect(followed.locator(".luca-followed-tag")).toHaveText(
      "Needs your OK in Claude Code",
    );
    await expect(followed.getByRole("button")).toHaveCount(1);
    const open = followed.getByTestId(`needs-you-followed-open-${ASK}`);
    await expect(open).toHaveAttribute(
      "aria-label",
      "Release notes, Needs your OK in Claude Code. Open its page",
    );
    const style = (selector: string) =>
      list.locator(selector).evaluateAll((titles) =>
        titles.map((title) => {
          const css = getComputedStyle(title);
          return [css.fontSize, css.fontWeight, css.color].join(" ");
        }),
      );
    const titles = await style(".luca-place-row-title");
    expect(titles).toHaveLength(2);
    expect(titles[1]).toBe(titles[0]);
    const lefts = await followed.evaluate((item) => {
      const left = (selector: string) =>
        Math.round(
          item.querySelector(selector)?.getBoundingClientRect().left ?? -1,
        );
      return {
        title: left(".luca-place-row-title"),
        tag: left(".luca-followed-tag"),
      };
    });
    expect(Math.abs(lefts.tag - lefts.title)).toBeLessThanOrEqual(1);
    // Nothing in the item outranks its title: the ask is set at the page's
    // button-label size, weight 500 on the ask alone; its top sits where the
    // own ask's first line under who asks ("Details") sits.
    const type = await list.evaluate((plate) => {
      const css = (selector: string) => {
        const el = plate.querySelector(selector);
        if (!el) return null;
        const s = getComputedStyle(el);
        return { size: s.fontSize, weight: s.fontWeight };
      };
      const own = plate.querySelector('li[data-needs-kind="permission"]');
      const mine = plate.querySelector('li[data-needs-kind="followed"]');
      const gap = (item: Element | null, below: string) => {
        const meta = item?.querySelector(".luca-place-row-summary");
        const next = item?.querySelector(below);
        if (!meta || !next) return null;
        return (
          next.getBoundingClientRect().top - meta.getBoundingClientRect().bottom
        );
      };
      return {
        title: css('li[data-needs-kind="followed"] .luca-place-row-title'),
        meta: css('li[data-needs-kind="followed"] .luca-place-row-summary'),
        ask: css('li[data-needs-kind="followed"] .luca-followed-tag'),
        where: css('li[data-needs-kind="followed"] .luca-followed-tag__where'),
        button: css('li[data-needs-kind="permission"] .luca-quiet-button'),
        ownGap: gap(own, ".luca-ask-extra"),
        askGap: gap(mine, ".luca-ask-answers"),
      };
    });
    record(`needs-you-type-${scheme}`, type);
    expect(type.ask?.size).toBe(type.button?.size);
    expect(Number.parseFloat(type.ask?.size ?? "99")).toBeLessThan(
      Number.parseFloat(type.title?.size ?? "0"),
    );
    expect(type.ask?.weight).toBe("500");
    expect(type.where?.weight).toBe("400");
    expect(type.ownGap).not.toBeNull();
    // WP-80b, Decided 11: no dot (every item here needs you), its words on
    // the item's left edge, and its baseline under the meta line's baseline
    // by what "Details" keeps in the own item.
    const lines = await list.evaluate((plate) => {
      const baseline = (element: Element | null | undefined) => {
        if (!element) return null;
        const probe = document.createElement("span");
        probe.style.cssText =
          "display:inline-block;width:0;height:0;vertical-align:baseline";
        element.appendChild(probe);
        const at = probe.getBoundingClientRect().bottom;
        probe.remove();
        return at;
      };
      const own = plate.querySelector('li[data-needs-kind="permission"]');
      const mine = plate.querySelector('li[data-needs-kind="followed"]');
      const ownMeta = baseline(own?.querySelector(".luca-place-row-summary"));
      const details = [
        ...(own?.querySelectorAll(".luca-ask-extra button") ?? []),
      ].find((button) => button.textContent?.trim() === "Details");
      const ownDetails = baseline(details);
      const meta = baseline(mine?.querySelector(".luca-place-row-summary"));
      const tag = mine?.querySelector(".luca-followed-tag");
      const ask = baseline(tag?.querySelector(".luca-followed-tag__text"));
      const title = mine?.querySelector(".luca-place-row-title");
      return {
        ownDistance:
          ownMeta !== null && ownDetails !== null
            ? Math.round((ownDetails - ownMeta) * 10) / 10
            : null,
        askDistance:
          meta !== null && ask !== null
            ? Math.round((ask - meta) * 10) / 10
            : null,
        dot: tag ? getComputedStyle(tag, "::before").content : null,
        textLeft:
          Math.round(
            (tag
              ?.querySelector(".luca-followed-tag__text")
              ?.getBoundingClientRect().left ?? -1) * 10,
          ) / 10,
        itemLeft:
          Math.round((title?.getBoundingClientRect().left ?? -1) * 10) / 10,
        // The own item's answers: the gap between its two pills.
        pillGap: (() => {
          const pills = [
            ...(own?.querySelectorAll(".luca-ask-answers button") ?? []),
          ].map((button) => button.getBoundingClientRect());
          return pills.length > 1
            ? Math.round((pills[1].left - pills[0].right) * 10) / 10
            : null;
        })(),
      };
    });
    record(`needs-you-ask-line-${scheme}`, lines);
    // The ask's own gaps, as decided in round 2: "Details" 23 under the
    // meta line, the pills 6 apart, whatever order the styles load in.
    expect(lines.ownDistance).toBeGreaterThanOrEqual(22.5);
    expect(lines.ownDistance).toBeLessThanOrEqual(23.5);
    expect(lines.pillGap).toBe(6);
    expect(lines.dot).toBe("none");
    expect(Math.abs(lines.textLeft - lines.itemLeft)).toBeLessThanOrEqual(0.5);
    expect(lines.ownDistance).not.toBeNull();
    expect(
      Math.abs((lines.askDistance ?? 99) - (lines.ownDistance ?? 0)),
    ).toBeLessThanOrEqual(0.5);
    // From the keyboard the whole item shows its ring (the row's ::after).
    await page.keyboard.press("Shift");
    await open.focus();
    const ring = await open.evaluate((button) => ({
      visible: button.matches(":focus-visible"),
      after: getComputedStyle(button, "::after").outlineStyle,
    }));
    record(`needs-you-focus-${scheme}`, ring);
    expect(ring).toEqual({ visible: true, after: "solid" });
    await expect(card).toContainText("2 waiting");
    record(`needs-you-page-${scheme}`, {
      kinds,
      head: await card
        .locator(".luca-place-page-head, header")
        .first()
        .innerText(),
    });
    await shot(page, `NY-needs-you-page-1311-${scheme}`);
    // Its name opens what the stack's name opens: the session's page.
    await open.click();
    await expect(page).toHaveURL(/#\/apps\/claude\?/);
  });

for (const scheme of ["dark", "light"] as const)
  test(`an elapsed time reads at 4.5:1 on its own background (${scheme})`, async ({
    page,
  }) => {
    const chat = await boot(page, scheme);
    await openChat(page, chat);
    const elapsed = page
      .getByTestId("room-stack")
      .locator(".luca-activity-item__elapsed")
      .first();
    await expect(elapsed).toBeVisible();
    // The text's colour over the backgrounds under it, composited up the
    // tree from the page's own.
    const measured = await elapsed.evaluate((node) => {
      const parse = (value: string) => {
        const parts = value.match(/[\d.]+/g)?.map(Number) ?? [];
        return {
          r: parts[0] ?? 0,
          g: parts[1] ?? 0,
          b: parts[2] ?? 0,
          a: parts[3] ?? 1,
        };
      };
      const over = (
        top: ReturnType<typeof parse>,
        under: ReturnType<typeof parse>,
      ) => ({
        r: top.r * top.a + under.r * (1 - top.a),
        g: top.g * top.a + under.g * (1 - top.a),
        b: top.b * top.a + under.b * (1 - top.a),
        a: 1,
      });
      const chain: Element[] = [];
      for (let at: Element | null = node; at; at = at.parentElement)
        chain.unshift(at);
      let ground = { r: 255, g: 255, b: 255, a: 1 };
      for (const each of chain) {
        const bg = parse(getComputedStyle(each).backgroundColor);
        if (bg.a > 0) ground = over(bg, ground);
      }
      const ink = over(parse(getComputedStyle(node).color), ground);
      const lum = (c: { r: number; g: number; b: number }) => {
        const lin = (v: number) => {
          const x = v / 255;
          return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
      };
      const [hi, lo] = [lum(ink), lum(ground)].sort((a, b) => b - a);
      return {
        text: node.textContent,
        color: getComputedStyle(node).color,
        ground: `rgb(${Math.round(ground.r)}, ${Math.round(ground.g)}, ${Math.round(ground.b)})`,
        ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
      };
    });
    record(`elapsed-contrast-${scheme}`, measured);
    expect(measured.ratio).toBeGreaterThanOrEqual(4.5);
    // A one-line work row in the stack is 44px.
    const rows = await page
      .getByTestId("room-stack")
      .locator(".luca-handoff-item:not(.luca-runtime-task-item)")
      .evaluateAll((items) =>
        items.map((item) => Math.round(item.getBoundingClientRect().height)),
      );
    record(`row-heights-${scheme}`, rows);
    expect(rows.length).toBeGreaterThan(0);
    for (const height of rows) expect(height).toBe(44);
  });

test("the folded stack counts what needs you", async ({ page }) => {
  const chat = await boot(page, "dark");
  await approvals(page, [chat]);
  await openChat(page, chat);
  await expect(page.getByTestId("room-stack-hide")).toBeVisible();
  // Luca's own task asks through that same OK: one thing, counted once. Its
  // row waits for the card above, calm (WP-80b R3).
  await expect(page.getByTestId(`own-task-row-${OWN}`)).toHaveAttribute(
    "data-handoff-tone",
    "calm",
  );
  await page.getByTestId("room-stack-hide").click();
  const fold = page.getByTestId("pending-held");
  // The OK waiting in the chat and the session that needs an OK.
  // What it is first: the count, the first ask, then a quiet Show.
  await expect(fold.getByTestId("room-stack-fold-count")).toHaveText(
    "2 need you",
  );
  await expect(fold.locator(".luca-room-stack__fold-show")).toHaveText("Show");
  const order = await fold.evaluate((button) =>
    [...button.children].map((child) => child.className),
  );
  expect(order).toEqual([
    "luca-room-stack__fold-count",
    "luca-room-stack__fold-title",
    "luca-room-stack__fold-show",
  ]);
  const count = await fold
    .getByTestId("room-stack-fold-count")
    .evaluate((element) => getComputedStyle(element).fontWeight);
  expect(count).toBe("500");
  // From the keyboard, the line shows a focus ring.
  await fold.evaluate((button) => (button as HTMLElement).blur());
  await page.keyboard.press("Shift");
  await fold.focus();
  const ring = await fold.evaluate((button) => ({
    visible: button.matches(":focus-visible"),
    style: getComputedStyle(button).outlineStyle,
    width: getComputedStyle(button).outlineWidth,
  }));
  expect(ring.visible).toBe(true);
  expect(ring.style).toBe("solid");
  expect(ring.width).toBe("2px");
  record("folded", { text: await fold.innerText() });
  await shot(page, "F-folded-count-1311-dark");
});

test("the classic layout: the same words, no engineering sentence", async ({
  page,
}) => {
  const chat = await boot(page, "dark", { frame: false });
  await openChat(page, chat);
  const card = page.getByTestId("runtime-task-result-receipt");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("receipt-followed-tag")).toBeVisible();
  await expect(card).not.toContainText("not observing");
  await expect(card).not.toContainText("Handle approvals");
  const own = page.getByTestId(`own-task-row-${OWN}`);
  await expect(own.locator(".luca-followed-tag")).toHaveText("Working");
  // The classic row keeps the same type: the name at text-base, the tag at
  // text-xs.
  for (const row of await rowType(page))
    expect(row, String(row.id)).toMatchObject({ name: 1, tag: 0.75 });
  record("classic", {
    card: await card.innerText(),
    own: await own.innerText(),
    old: await oldWordsShown(page),
  });
  expect(await oldWordsShown(page)).toEqual([]);
  await shot(page, "K-classic-row-1311-dark");
});

// ── WP-80b ─────────────────────────────────────────────────────────────

test("the opened stack's Needs you holds what its folded line counts", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  await approvals(page, [chat]);
  await openChat(page, chat);
  await page.getByTestId("room-stack-hide").click();
  const fold = page.getByTestId("room-stack-fold-count");
  await expect(fold).toHaveText("2 need you");
  const folded = Number.parseInt((await fold.innerText()) ?? "", 10);
  await page.getByTestId("pending-held").click();
  const stack = page.getByTestId("room-stack");
  // The same set, from the same function: the room's own ask, then the
  // followed session that needs an OK, in "Needs you".
  const section = await stack.evaluate((element) => {
    const body = element.querySelector(".luca-room-stack__body");
    const needs = [
      ...(body?.querySelectorAll(
        ".luca-room-stack__asks > .luca-ask, .luca-room-stack__followed .luca-handoff-item",
      ) ?? []),
    ];
    const subhead = body?.querySelector(".luca-room-stack__subhead");
    const subheadAt = subhead?.getBoundingClientRect().top ?? 0;
    const work = [
      ...(body?.querySelectorAll(
        ".luca-activity-shelf .luca-handoff-item, .luca-activity-shelf .luca-runtime-task-item",
      ) ?? []),
    ].filter((item) => (item as HTMLElement).offsetParent !== null);
    return {
      heading: element
        .querySelector(".luca-room-stack__head h2")
        ?.textContent?.trim(),
      needs: needs.map(
        (item) =>
          item.getAttribute("data-testid") ??
          item.getAttribute("data-needs-key") ??
          item.className,
      ),
      needsAboveWork: needs.every(
        (item) => item.getBoundingClientRect().bottom <= subheadAt + 0.5,
      ),
      subhead: subhead?.textContent?.trim(),
      work: [...new Set(work.map((item) => item.getAttribute("data-testid")))],
    };
  });
  record("wp80b-needs-section", { folded, section });
  expect(section.heading).toBe(`Needs you · ${folded}`);
  expect(section.needs).toHaveLength(folded);
  expect(section.needs).toContain(`handoff-row-${ASK}`);
  expect(section.needsAboveWork).toBe(true);
  // "Current work" counts only the rest: Luca's own task, the working
  // session, the Codex chat and the finished one.
  expect(section.work).toHaveLength(4);
  expect(section.subhead).toBe(`Current work · ${section.work.length}`);
  // Luca's own task waits on the OK drawn above it: the row says it waits,
  // calmly, with no dot, and keeps its place; the rail keeps its own word
  // (WP-80b round 2).
  const own = page.getByTestId(`own-task-row-${OWN}`);
  const ownTag = own.locator(".luca-followed-tag");
  await expect(ownTag.locator(".luca-followed-tag__text")).toHaveText(
    "Waiting for your OK",
  );
  await expect(ownTag).toHaveAttribute("data-tone", "calm");
  const ownMark = await ownTag.evaluate(
    (tag) => getComputedStyle(tag, "::before").content,
  );
  expect(ownMark).toBe("none");
  expect(section.work[0]).toBe(`own-task-row-${OWN}`);
  record("wp80b-own-under-ask", { ownMark, first: section.work[0] });
  await shot(page, "F2-folded-line-opened-1311-dark");
  await openApp(page);
  await expect(railTag(page, OWN)).toHaveText("Needs you");
});

for (const scheme of ["dark", "light"] as const)
  test(`a ring sorts with errors and keeps its word on the rail (${scheme})`, async ({
    page,
  }) => {
    const chat = await boot(page, scheme);
    await openChat(page, chat);
    // A followed session that stopped, one with no news for a day, one Luca
    // can't follow: each a ring.
    await change(page, WORKING, {
      nativeProgress: { step: "interrupted", at: Date.now() - 60_000 },
    });
    await change(page, DONE, {
      nativeFollowEnded: "stopped_after_a_day",
      nativeProgress: { step: "working", at: Date.now() - 26 * 3_600_000 },
    });
    await change(page, CODEX, { nativeFollowEnded: "lost_track" });
    const rows = page.locator(
      '[data-testid^="handoff-row-"], [data-testid^="own-task-row-"]',
    );
    await expect(page.getByTestId(`handoff-row-${WORKING}`)).toHaveAttribute(
      "data-handoff-tone",
      "unsure",
    );
    await expect
      .poll(() =>
        rows.evaluateAll((each) =>
          each.map((row) => row.getAttribute("data-testid")),
        ),
      )
      .toEqual([
        `handoff-row-${ASK}`,
        // What wants a look, oldest first, above what is working.
        `handoff-row-${DONE}`,
        `handoff-row-${WORKING}`,
        `handoff-row-${CODEX}`,
        `own-task-row-${OWN}`,
      ]);
    // Each says its word, with its ring.
    const tags = await page.evaluate(
      (ids) =>
        ids.map((id) => {
          const tag = document.querySelector(
            `[data-testid="handoff-row-${id}"] .luca-followed-tag`,
          );
          return {
            id,
            text: tag?.querySelector(".luca-followed-tag__text")?.textContent,
            spoken: tag?.textContent,
            ring: tag ? getComputedStyle(tag, "::before").boxShadow : null,
          };
        }),
      [WORKING, DONE, CODEX],
    );
    for (const tag of tags) expect(tag.ring, tag.id).toContain("inset");
    // The same words with two marks never read alike (WP-80b round 2): a
    // session's own stop says where; lost track is not "can't follow it".
    expect(tags.map((tag) => tag.text)).toEqual([
      "Stopped in Claude Code",
      "Working · no news for a day",
      "Delivered · lost track of it",
    ]);
    // What the ring says is said to a screen reader too.
    for (const tag of tags)
      expect(tag.spoken, tag.id).toBe(`${tag.text}, needs a look`);
    await shot(page, `R-rings-stack-1311-${scheme}`);
    // The rail keeps each with its short word, never a bare time.
    await openApp(page);
    const railWords = (taskId: string) =>
      railTag(page, taskId).locator(".luca-followed-tag__text");
    await expect(railWords(WORKING)).toHaveText("Stopped");
    await expect(railWords(DONE)).toHaveText("No news");
    await expect(railTag(page, WORKING)).toHaveText("Stopped, needs a look");
    await expect(railTag(page, DONE)).toHaveText("No news, needs a look");
    const rail = {
      stopped: await railWords(WORKING).innerText(),
      noNews: await railWords(DONE).innerText(),
    };
    // The Codex session's rail lives on Codex's page, which this fixture
    // does not connect; railWork.test.mjs holds that can't-follow stays.
    record(`wp80b-rings-${scheme}`, { tags, rail });
    await shot(page, `R-rings-rail-1311-${scheme}`);
  });

test("every one-line work row is 44px, Luca's own included", async ({
  page,
}) => {
  const chat = await boot(page, "dark");
  await openChat(page, chat);
  await expect(page.getByTestId(`own-task-row-${OWN}`)).toBeVisible();
  const heights = await page
    .getByTestId("room-stack")
    .locator(".luca-handoff-item")
    .evaluateAll((items) =>
      items.map((item) => ({
        id: item.getAttribute("data-testid"),
        height: Math.round(item.getBoundingClientRect().height * 10) / 10,
        lines: (() => {
          const label = item.querySelector(".luca-activity-item__label");
          if (!label) return null;
          const line = Number.parseFloat(getComputedStyle(label).lineHeight);
          return line > 0 ? Math.round(label.clientHeight / line) : null;
        })(),
      })),
    );
  record("wp80b-row-heights", heights);
  expect(heights.map((row) => row.id)).toContain(`own-task-row-${OWN}`);
  for (const row of heights) expect(row.height, String(row.id)).toBe(44);
});

test("the classic receipt: its summary is quieter than the state word", async ({
  page,
}) => {
  const chat = await boot(page, "dark", { frame: false });
  await openChat(page, chat);
  const card = page.getByTestId("runtime-task-result-receipt").first();
  await expect(card.getByTestId("receipt-asked")).toBeVisible();
  const measured = await card.evaluate((receipt) => {
    const parse = (value: string) => {
      const parts = value.match(/[\d.]+/g)?.map(Number) ?? [];
      return {
        r: parts[0] ?? 0,
        g: parts[1] ?? 0,
        b: parts[2] ?? 0,
        a: value.startsWith("rgba") ? (parts[3] ?? 1) : 1,
      };
    };
    type Rgba = ReturnType<typeof parse>;
    const over = (top: Rgba, under: Rgba) => ({
      r: top.r * top.a + under.r * (1 - top.a),
      g: top.g * top.a + under.g * (1 - top.a),
      b: top.b * top.a + under.b * (1 - top.a),
      a: 1,
    });
    const lum = (c: Rgba) => {
      const lin = (v: number) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    };
    const contrast = (node: Element | null) => {
      if (!node) return null;
      const chain: Element[] = [];
      for (let at: Element | null = node; at; at = at.parentElement)
        chain.unshift(at);
      let ground: Rgba = { r: 255, g: 255, b: 255, a: 1 };
      for (const each of chain) {
        const bg = parse(getComputedStyle(each).backgroundColor);
        if (bg.a > 0) ground = over(bg, ground);
      }
      const ink = over(parse(getComputedStyle(node).color), ground);
      const [hi, lo] = [lum(ink), lum(ground)].sort((a, b) => b - a);
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
    const tag = receipt.querySelector('[data-testid="receipt-followed-tag"]');
    return {
      word: tag?.textContent,
      wordTone: tag?.getAttribute("data-tone"),
      wordContrast: contrast(tag),
      summaryContrast: contrast(
        receipt.querySelector('[data-testid="receipt-asked"]'),
      ),
    };
  });
  record("wp80b-classic-receipt", measured);
  expect(measured.summaryContrast).toBeGreaterThanOrEqual(4.5);
  expect(measured.wordContrast ?? 0).toBeGreaterThan(
    measured.summaryContrast ?? 99,
  );
  await shot(page, "K2-classic-receipt-1311-dark");
});
