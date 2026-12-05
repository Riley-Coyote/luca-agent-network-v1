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
    await expect(line).toHaveText("Needs your OK");
    await expect(railTag(page, ASK)).toHaveText("Needs your OK");
    for (const [size, label] of [
      [WIDE, "1311"],
      [NARROW, "900"],
    ] as const) {
      await page.setViewportSize(size);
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
      `handoff-row-${DONE}`,
      `handoff-row-${CODEX}`,
    ]);
    for (const [size, label] of [
      [WIDE, "1311"],
      [NARROW, "900"],
    ] as const) {
      await page.setViewportSize(size);
      shots[`chat-${label}`] = await shot(
        page,
        `P2-luca-sorted-stack-${label}-${scheme}`,
      );
    }
    record(`first-pictures-${scheme}`, { order, shots });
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
  const states: [string, Partial<Task>, string, string][] = [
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
      "Has a question",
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
      "Needs your OK",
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
      "Needs you",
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
      "Hit an error in Claude Code",
      "failed",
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
      "Delivered · can't follow it from here",
      "calm",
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
    await expect(tag(WORKING)).toHaveText(text);
    await expect(tag(WORKING)).toHaveAttribute("data-tone", tone);
    seen[name] = {
      text: (await tag(WORKING).innerText()).trim(),
      tone: await tag(WORKING).getAttribute("data-tone"),
    };
    await shot(page, `R-row-${name}`);
  }
  await change(page, WORKING, {
    state: "awaiting_native",
    nativeFollowEnded: undefined,
    nativeProgress: { step: "finished", at: Date.now() },
  });
  await expect(tag(WORKING)).toHaveText(/^Finished · \d{1,2}:\d{2} (am|pm)$/);
  await expect(tag(WORKING)).toHaveAttribute("data-tone", "done");
  seen.finished = {
    text: (await tag(WORKING).innerText()).trim(),
    tone: "done",
  };
  // Claude Code has no proven way to bring a session forward: no Open.
  await expect(
    page.getByTestId(`handoff-row-${ASK}`).getByRole("button", {
      name: /^Open/,
    }),
  ).toHaveCount(0);
  await expect(
    page
      .getByTestId(`handoff-row-${CODEX}`)
      .getByRole("button", { name: /^Open in Codex/ }),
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
  await expect(railTag(page, OWN)).toHaveText("Needs your OK");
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
  const chatOld = await oldWordsShown(page);
  record("agreement-needs-you", { said, own, conversation, appOld, chatOld });
  expect(said).toEqual({
    rail: "Needs your OK",
    list: "Needs your OK",
    foot: "Needs your OK",
  });
  expect(own).toEqual({
    rail: "Needs your OK",
    list: "Needs your OK",
    foot: "Needs your OK",
  });
  expect(conversation).toEqual({
    followed: "Needs your OK",
    own: "Needs your OK",
  });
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
    conversation,
    appOld,
    chatOld,
    homeOld,
  });
  expect(said.rail).toBe("Finished");
  expect(said.list).toBe("Finished");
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
  // A need that is over before the window saw it never notifies.
  await change(page, DONE, {
    nativeProgress: {
      step: "needs_you",
      needsYouKind: "question",
      at: Date.now(),
    },
  });
  await change(page, DONE, {
    nativeProgress: { step: "finished", at: Date.now() },
  });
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

test("the folded stack counts what needs you", async ({ page }) => {
  const chat = await boot(page, "dark");
  await approvals(page, [chat]);
  await openChat(page, chat);
  await expect(page.getByTestId("room-stack-hide")).toBeVisible();
  await page.getByTestId("room-stack-hide").click();
  const fold = page.getByTestId("pending-held");
  // The OK waiting in the chat and the session that needs an OK.
  await expect(fold.locator(".luca-room-stack__fold-show")).toHaveText(
    "2 needs you",
  );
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
  record("classic", {
    card: await card.innerText(),
    own: await own.innerText(),
    old: await oldWordsShown(page),
  });
  expect(await oldWordsShown(page)).toEqual([]);
  await shot(page, "K-classic-row-1311-dark");
});
