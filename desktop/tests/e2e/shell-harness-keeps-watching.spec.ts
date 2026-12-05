import { expect, type Page, test } from "@playwright/test";

import { installMockBridge } from "../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../helpers/features";
import { waitForAnimations } from "../helpers/animations";
import {
  createHarnessDashboardFixture,
  HARNESS_FIXTURE_FOLDER,
  HARNESS_FIXTURE_LUCA,
  type HarnessDashboardFixture,
} from "../../src/testing/harnessDashboardFixture";
import { HARNESS_FIXTURE_LONG_RESULT } from "../../src/testing/harnessLongResult";

/**
 * WP-72: the Claude Code page keeps what you were watching. The state seen in
 * the real window on Dec 3: no native sessions, an empty status answer, and
 * one finished Claude Code task that has a provider session id and no native
 * session row.
 */

const FINISHED = "fixture-claude-finished";
const FINISHED_TITLE = "Long-term design for the quiet-hours bug";
const FINISHED_RESULT =
  "The quiet-hours design is written up, with the two open questions listed at the end.";
const READY_CLAUDE = {
  statusId: "claude",
  runtimeId: "claude_code",
  label: "Claude Code",
  executable: "/usr/local/bin/claude",
  version: null,
  readiness: "ready",
  authentication: "ready",
  lastVerifiedAt: "2026-12-03T16:00:00Z",
  reason: null,
};

test.use({
  viewport: { width: 1316, height: 917 },
  colorScheme: "dark",
  trace: "off",
  video: "off",
});

type Fixture = HarnessDashboardFixture;
type Shape = (fixture: Fixture) => void;

function finishedTask(fixture: Fixture) {
  const base = fixture.tasks[0];
  return {
    ...base,
    taskId: FINISHED,
    summary: FINISHED_TITLE,
    state: "succeeded" as const,
    providerSessionId: "4f1c2a9e-provider-session",
    currentStep: null,
    startedAt: "2026-12-03T15:40:00.000Z",
    updatedAt: "2026-12-03T16:12:00.000Z",
    completedAt: "2026-12-03T16:12:00.000Z",
  };
}

/** The state seen: no native sessions, an empty status answer, one finished task. */
const seenState: Shape = (fixture) => {
  fixture.tasks = [finishedTask(fixture)];
  fixture.results = { [FINISHED]: FINISHED_RESULT };
  fixture.lists.claude_code.sessions = [];
  fixture.connections = [];
};

/**
 * The owner's screen on Dec 3 (WP-72 item 6): a native Claude Code session
 * open now, whose provider session is a running Polyphonic task's, drawn with
 * the task's step and Stop; six other open sessions; a capped list of 48.
 */
const OWNER_TASK = "fixture-owner-task";
const OWNER_SESSION = "fixture-session-owner-live";
const OWNER_TITLE = "Claude Code session 60455e83";
/** The made-up title is never shown: an untitled session is its folder. */
const OWNER_NAME = "luca-agent-network-v1";
const OWNER_LIVE_MESSAGE =
  "Root cause holds up in the engine’s own code. Now checking what writes into a job, and the other places that read the environment.";
const OWNER_FINAL_MESSAGE =
  "Done. The design note is written, with the two open questions at the end.";
const ownerScreen: Shape = (fixture) => {
  const at = "2026-12-03T22:10:00.000Z";
  const base = fixture.lists.claude_code.sessions[0];
  if (!base) throw new Error("Fixture session is missing.");
  const live = (index: number) => ({
    ...base,
    selectionKey: `stable-owner-live-${index}`,
    sessionId: `fixture-session-owner-other-${index}`,
    title: `Claude Code session other${index}`,
    workspace: "prompt-ghost",
    latestTaskId: null,
    updatedAt: at,
  });
  const saved = (index: number) => ({
    ...base,
    selectionKey: `stable-owner-saved-${index}`,
    sessionId: `fixture-session-owner-saved-${index}`,
    title: `Claude Code session saved${index}`,
    routing: "saved_claude" as const,
    liveState: "saved" as const,
    canSend: false,
    canContinue: true,
    latestTaskId: null,
    updatedAt: `2026-11-${String(10 + (index % 18)).padStart(2, "0")}T10:00:00.000Z`,
  });
  fixture.lists.claude_code = {
    ...fixture.lists.claude_code,
    truncated: true,
    notice:
      "Current-profile metadata only; recent saved files do not prove live work. Selections expire after five minutes.",
    sessions: [
      {
        ...base,
        selectionKey: "stable-owner-session",
        sessionId: OWNER_SESSION,
        title: OWNER_TITLE,
        // A made-up title: the session carries none of its own.
        titled: false,
        workspace: "luca-agent-network-v1",
        workingFolder: "/synthetic/harness/luca-agent-network-v1",
        latestTaskId: OWNER_TASK,
        updatedAt: at,
      },
      ...[1, 2, 3, 4, 5, 6].map(live),
      ...Array.from({ length: 40 }, (_, index) => saved(index + 1)),
    ],
  };
  fixture.transcripts[OWNER_SESSION] = {
    sessionId: OWNER_SESSION,
    title: OWNER_TITLE,
    messages: [{ role: "assistant", text: OWNER_LIVE_MESSAGE }],
    truncated: true,
    usage: null,
  };
  fixture.tasks = [
    {
      ...fixture.tasks[0],
      taskId: OWNER_TASK,
      summary: "Fable: long-term design for the Mnemos quiet-hours bug",
      workingFolder: "/synthetic/harness/luca-agent-network-v1",
      providerSessionId: "60455e83-provider-session",
      currentStep: "Editing files",
      startedAt: "2026-12-03T21:40:00.000Z",
      updatedAt: at,
    },
    {
      ...finishedTask(fixture),
      taskId: "fixture-owner-earlier",
      summary: "An earlier finished task",
    },
  ];
  fixture.results = {
    [OWNER_TASK]:
      "The design note is written, with the two open questions at the end.",
  };
  fixture.connections = [];
};

/**
 * How the owner's session can look at the finish, from the code:
 * "saved": it stays and turns saved; "dropped": the capped walk or a file
 * being rewritten leaves it out (targets.rs); "failed": the list read fails
 * because a file changed while listing; "renewed": its short-lived id is
 * reissued after the five-minute lease.
 */
type OwnerFinish = "saved" | "dropped" | "failed" | "renewed";
async function finishOwnerTask(page: Page, how: OwnerFinish) {
  await page.evaluate(
    ({ how, task, session, final }) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      const record = fixture?.tasks.find((each) => each.taskId === task);
      if (!fixture || !record) throw new Error("Owner fixture is missing.");
      const list = fixture.lists.claude_code;
      const owner = list.sessions.find((each) => each.sessionId === session);
      const transcript = fixture.transcripts[session];
      if (transcript)
        transcript.messages.push({ role: "assistant", text: final });
      if (owner) {
        owner.liveState = "saved";
        owner.routing = "saved_claude";
        owner.canSend = false;
        owner.canContinue = true;
      }
      if (how === "dropped")
        list.sessions = list.sessions.filter((each) => each !== owner);
      if (how === "failed")
        fixture.catalogueError =
          "The connected session catalogue changed while listing.";
      if (how === "renewed" && owner && transcript) {
        const renewed = `${session}-renewed`;
        owner.sessionId = renewed;
        fixture.transcripts[renewed] = { ...transcript, sessionId: renewed };
        delete fixture.transcripts[session];
      }
      const at = new Date(Date.parse(record.updatedAt) + 60_000).toISOString();
      Object.assign(record, {
        state: "succeeded",
        currentStep: null,
        updatedAt: at,
        completedAt: at,
      });
      window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
        "luca://runtime-task",
        structuredClone(record),
      );
    },
    {
      how,
      task: OWNER_TASK,
      session: OWNER_SESSION,
      final: OWNER_FINAL_MESSAGE,
    },
  );
}

async function boot(
  page: Page,
  shape?: Shape,
  afterBridge?: (page: Page) => Promise<void>,
) {
  const fixture = createHarnessDashboardFixture();
  shape?.(fixture);
  await page.addInitScript(
    ({ fixture, key }) => {
      window.__BUZZ_E2E_HARNESS_DASHBOARD__ = fixture;
      const previous = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(
        key,
        JSON.stringify({ ...previous, "shell-frame": true }),
      );
      // A window in the background runs no animation frames. The gate stands in
      // for it; motion reads this function once, when it loads.
      const real = window.requestAnimationFrame.bind(window);
      const frames = { paused: false };
      Object.assign(window, { __WP72_FRAMES__: frames });
      window.requestAnimationFrame = (callback) =>
        frames.paused ? 0 : real(callback);
    },
    { fixture, key: FEATURE_OVERRIDES_STORAGE_KEY },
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
  await afterBridge?.(page);
  await page.goto("/#/dashboard");
  await expect(page.getByTestId("home-dashboard")).toBeVisible();
  await page.evaluate(async (pubkey) => {
    const runtime = window as typeof window & {
      __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: (
        command: string,
        input: unknown,
      ) => Promise<unknown>;
      __BUZZ_E2E_QUERY_CLIENT__?: {
        invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
      };
    };
    if (!runtime.__BUZZ_E2E_INVOKE_MOCK_COMMAND__)
      throw new Error("Mock native bridge is unavailable.");
    await runtime.__BUZZ_E2E_INVOKE_MOCK_COMMAND__("open_dm", {
      pubkeys: [pubkey],
    });
    await runtime.__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries({
      queryKey: ["channels"],
    });
  }, HARNESS_FIXTURE_LUCA);
  const toggle = page.getByRole("button", {
    name: "Switch to dark appearance",
    exact: true,
  });
  if (await toggle.count()) await toggle.click();
}

async function openClaudePage(page: Page) {
  await page.evaluate(() => {
    window.location.hash = "/apps/claude";
  });
  const workspace = page.getByTestId("harness-workspace");
  await expect(workspace).toBeVisible();
  // Luca's conversation is found: the page can act for it.
  await expect(
    workspace.getByText("Getting your chat with Luca ready.", { exact: false }),
  ).toHaveCount(0);
  return workspace;
}

function row(page: Page, title: string) {
  return page
    .locator(".hws-catalogue")
    .getByRole("button", { name: new RegExp(title) });
}

async function commandCount(page: Page, command: string) {
  return page.evaluate(
    (wanted) =>
      (
        (window as typeof window & { __BUZZ_E2E_COMMANDS__?: string[] })
          .__BUZZ_E2E_COMMANDS__ ?? []
      ).filter((entry) => entry === wanted).length,
    command,
  );
}

/** The window goes to the background: hidden, and no animation frames. */
async function background(page: Page, hidden: boolean) {
  await page.evaluate((hidden) => {
    (
      window as typeof window & { __WP72_FRAMES__: { paused: boolean } }
    ).__WP72_FRAMES__.paused = true;
    if (!hidden) return;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

/** The app hears of a task's change the way it does from the native side. */
async function finishTask(
  page: Page,
  taskId: string,
  change: { result: string; dropSessions?: boolean },
) {
  await page.evaluate(
    ({ taskId, change }) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      const task = fixture?.tasks.find(
        (candidate) => candidate.taskId === taskId,
      );
      if (!fixture || !task) throw new Error("Fixture task is missing.");
      const at = new Date(Date.parse(task.updatedAt) + 60_000).toISOString();
      Object.assign(task, {
        state: "succeeded",
        currentStep: null,
        providerSessionId: task.providerSessionId ?? "9b2e-provider-session",
        updatedAt: at,
        completedAt: at,
      });
      fixture.results[taskId] = change.result;
      if (change.dropSessions) fixture.lists.claude_code.sessions = [];
      window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
        "luca://runtime-task",
        structuredClone(task),
      );
    },
    { taskId, change },
  );
}

/** Console warnings and errors, kept verbatim for the report. */
function watchConsole(page: Page, label: string) {
  const lines: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning" || message.type() === "error")
      lines.push(`${message.type()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => lines.push(`pageerror: ${error.message}`));
  return () => {
    for (const line of lines) console.log(`CONSOLE [${label}] ${line}`);
    console.log(`CONSOLE [${label}] ${lines.length} warnings and errors`);
    return lines;
  };
}

test("the seen state: a finished task with no native row opens its record", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const consoleLines = watchConsole(page, "seen state");
  await boot(page, seenState);
  const workspace = await openClaudePage(page);
  await expect(row(page, FINISHED_TITLE)).toBeVisible();
  await row(page, FINISHED_TITLE).click();
  await expect(row(page, FINISHED_TITLE)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  await expect(workspace.locator(".hws-transcript")).toContainText(
    FINISHED_RESULT,
  );
  // The folder by its own name; the whole path is its title.
  await expect(workspace.locator(".hws-detail-head p")).toHaveText(
    HARNESS_FIXTURE_FOLDER.split("/").at(-1) ?? "",
  );
  await expect(workspace.locator(".hws-detail-head p")).toHaveAttribute(
    "title",
    HARNESS_FIXTURE_FOLDER,
  );
  await expect(workspace.locator(".hws-work-line")).toContainText(/^Finished /);
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toHaveCount(0);
  await waitForAnimations(page);
  await page.screenshot({
    path: test.info().outputPath("wp72-finished-task-open.png"),
  });
  consoleLines();
  expect(errors).toEqual([]);
});

test("the selected view is on the page right after the click, with frames stopped", async ({
  page,
}) => {
  await boot(page, seenState);
  await openClaudePage(page);
  await expect(row(page, FINISHED_TITLE)).toBeVisible();
  const heading = await page.evaluate(async (title) => {
    (
      window as typeof window & { __WP72_FRAMES__: { paused: boolean } }
    ).__WP72_FRAMES__.paused = true;
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>(".hws-session-row"),
    ].find((each) => each.textContent?.includes(title));
    if (!button) throw new Error("The finished row is missing.");
    button.click();
    // One task later, with no animation frame in between.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return document.querySelector(".hws-detail-head h2")?.textContent ?? null;
  }, FINISHED_TITLE);
  expect(heading).toBe(FINISHED_TITLE);
  // Frames stay stopped: the record is readable without them.
  await expect(page.locator(".hws-transcript")).toContainText(FINISHED_RESULT);
  await expect(
    page.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toHaveCount(0);
});

test("with reduced motion the selected view is there at once", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await boot(page, seenState);
  await openClaudePage(page);
  await expect(row(page, FINISHED_TITLE)).toBeVisible();
  const heading = await page.evaluate(async (title) => {
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>(".hws-session-row"),
    ].find((each) => each.textContent?.includes(title));
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return document.querySelector(".hws-detail-head h2")?.textContent ?? null;
  }, FINISHED_TITLE);
  expect(heading).toBe(FINISHED_TITLE);
});

test("a running task stays open when it finishes in a background window, with its result", async ({
  page,
}) => {
  await boot(page);
  const workspace = await openClaudePage(page);
  const title = "Check workspace keyboard access";
  await row(page, title).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await expect(
    workspace.locator(".hws-work-line .luca-followed-tag"),
  ).toHaveText("Working");
  await background(page, true);
  await finishTask(page, "fixture-claude-working", {
    result: "Keyboard access checked: every control is reachable.",
    dropSessions: true,
  });
  await expect(workspace.locator(".hws-work-line")).toContainText("Finished");
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await expect(workspace.locator(".hws-transcript")).toContainText(
    "Keyboard access checked",
  );
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toHaveCount(0);
  await waitForAnimations(page);
  await page.screenshot({
    path: test.info().outputPath("wp72-pane-after-finish.png"),
  });
});

test("a native session row for the task can leave the list; the task stays open, frames stopped", async ({
  page,
}) => {
  await boot(page, (fixture) => {
    const live = fixture.lists.claude_code.sessions[0];
    if (live) live.latestTaskId = "fixture-claude-working";
  });
  const workspace = await openClaudePage(page);
  const title = "Review native workspace layout";
  await row(page, title).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await background(page, false);
  await finishTask(page, "fixture-claude-working", {
    result: "Layout reviewed in the native session.",
    dropSessions: true,
  });
  await expect(workspace.locator(".hws-work-line")).toContainText("Finished");
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    "Check workspace keyboard access",
  );
  await expect(workspace.locator(".hws-transcript")).toContainText(
    "Layout reviewed in the native session.",
  );
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toHaveCount(0);
});

test("a selected session that leaves the list keeps its title and says so", async ({
  page,
}) => {
  await boot(page);
  const workspace = await openClaudePage(page);
  const title = "Review native workspace layout";
  await row(page, title).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await page.evaluate(() => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (!fixture) throw new Error("Fixture is missing.");
    fixture.lists.claude_code.sessions =
      fixture.lists.claude_code.sessions.filter(
        (session) => session.selectionKey !== "stable-fixture-claude-live",
      );
  });
  await workspace.getByRole("button", { name: "Refresh sessions" }).click();
  await expect(row(page, title)).toHaveCount(0);
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await expect(workspace.locator(".hws-session-detail")).toContainText(
    "This session is no longer in Claude Code’s list.",
  );
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toHaveCount(0);
});

test("the connection says only what is known", async ({ page }) => {
  // Something is wrong and the app knows what.
  await boot(page, (fixture) => {
    fixture.connections = [
      {
        ...READY_CLAUDE,
        readiness: "ready",
        authentication: "required",
        lastVerifiedAt: null,
        reason: "Claude Code is signed out on this Mac.",
      },
    ];
  });
  const workspace = await openClaudePage(page);
  const heading = workspace.locator(".hws-heading");
  const state = heading.getByTestId("place-page-state");
  const banner = workspace.locator(".hws-connection-warning");
  await expect(state).toHaveText("Connection needs attention");
  // Said once, under the name: no banner repeats it.
  await expect(banner).toHaveCount(0);
  await workspace
    .getByRole("button", { name: "Connection", exact: true })
    .click();
  await expect(workspace.locator(".hws-information")).toContainText(
    "Claude Code is signed out on this Mac.",
  );

  // Ready: no banner.
  await page.evaluate((ready) => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.connections = [ready];
  }, READY_CLAUDE);
  await workspace.getByRole("button", { name: "Refresh", exact: true }).click();
  // Ready: nothing is wrong, so there is no line under the name.
  await expect(state).toHaveCount(0);
  await expect(banner).toHaveCount(0);

  // A failed check after a good one keeps the good one.
  await page.evaluate(() => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.connections = { error: "runtime discovery failed" };
  });
  const before = await commandCount(page, "list_runtime_connection_status");
  await workspace.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect
    .poll(() => commandCount(page, "list_runtime_connection_status"))
    .toBeGreaterThan(before);
  await expect(state).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  // So does an empty one.
  await page.evaluate(() => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.connections = [];
  });
  await workspace.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect
    .poll(() => commandCount(page, "list_runtime_connection_status"))
    .toBeGreaterThan(before + 1);
  await expect(state).toHaveCount(0);
  await expect(banner).toHaveCount(0);
});

for (const failure of ["empty", "failed"] as const) {
  test(`a ${failure} check says the connection was not checked, and Try again checks again`, async ({
    page,
  }) => {
    await boot(page, (fixture) => {
      seenState(fixture);
      fixture.connections =
        failure === "empty" ? [] : { error: "runtime discovery failed" };
      fixture.api =
        failure === "empty" ? { connected: false } : { error: "unreadable" };
    });
    const workspace = await openClaudePage(page);
    const heading = workspace.locator(".hws-heading");
    const state = heading.getByTestId("place-page-state");
    const banner = workspace.locator(".hws-connection-warning");
    await expect(state).toContainText("Couldn’t check the connection");
    await expect(heading).not.toContainText("needs attention");
    await expect(banner).toHaveCount(0);
    await workspace
      .getByRole("button", { name: "Connection", exact: true })
      .click();
    await expect(state).toContainText("Couldn’t check the connection");
    const before = await commandCount(page, "list_runtime_connection_status");
    await page.evaluate((ready) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.connections = [ready];
    }, READY_CLAUDE);
    await state.getByRole("button", { name: "Try again", exact: true }).click();
    await expect
      .poll(() => commandCount(page, "list_runtime_connection_status"))
      .toBeGreaterThan(before);
    await expect(state).toHaveCount(0);
    await expect(banner).toHaveCount(0);
  });
}

test("a page opened while the window is hidden still reads its sessions and status", async ({
  page,
}) => {
  await boot(page, (fixture) => {
    fixture.tasks = [finishedTask(fixture)];
    fixture.results = { [FINISHED]: FINISHED_RESULT };
    fixture.lists.claude_code.sessions = [];
    // Every answer of the real list carries this note.
    fixture.lists.claude_code.notice =
      "Current-profile metadata only; recent saved files do not prove live work.";
    fixture.connections = [READY_CLAUDE];
  });
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const workspace = await openClaudePage(page);
  const heading = workspace.locator(".hws-heading");
  await expect(heading.getByTestId("place-page-state")).toHaveCount(0);
  await expect(heading).not.toContainText("needs attention");
  // A list that was read says what it is; its standing note has no line.
  await expect(workspace.locator(".hws-catalogue-foot")).not.toContainText(
    "Current-profile metadata only",
  );
  // The foot says where; the list's own rows are the count.
  await expect(workspace.locator(".hws-catalogue-foot")).toContainText(
    "On this Mac",
  );
  await expect(
    workspace.locator(
      '.hws-session-groups section:not([aria-label="Automated runs"]) .hws-session-row',
    ),
  ).toHaveCount(1);
  expect(await commandCount(page, "list_harness_sessions")).toBeGreaterThan(0);
  expect(await commandCount(page, "get_claude_api_connection")).toBeGreaterThan(
    0,
  );
  await row(page, FINISHED_TITLE).click();
  await expect(workspace.locator(".hws-transcript")).toContainText(
    FINISHED_RESULT,
  );
});

test("a sessions read that fails says so in the footer", async ({ page }) => {
  await boot(page, (fixture) => {
    seenState(fixture);
    fixture.connections = [READY_CLAUDE];
    fixture.catalogueError = "The native session list could not be read.";
  });
  const workspace = await openClaudePage(page);
  const foot = workspace.locator(".hws-catalogue-foot");
  await expect(foot).toContainText("Couldn’t read Claude Code’s sessions.");
  await expect(foot).not.toContainText("1 sessions");
  // The task's record does not depend on the native list.
  await row(page, FINISHED_TITLE).click();
  await expect(workspace.locator(".hws-transcript")).toContainText(
    FINISHED_RESULT,
  );
});

/** Leave the page for a chat, the way a person does, then come back. */
async function goToChat(page: Page) {
  await page.evaluate(() => {
    window.location.hash = "/channels/9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50";
  });
  await expect(page.getByTestId("harness-workspace")).toHaveCount(0);
}

test("a finished record is still open after leaving for a chat and coming back", async ({
  page,
}) => {
  await boot(page, seenState);
  const workspace = await openClaudePage(page);
  await row(page, FINISHED_TITLE).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  await goToChat(page);
  await page.goBack();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  await expect(workspace.locator(".hws-transcript")).toContainText(
    FINISHED_RESULT,
  );
  await expect(row(page, FINISHED_TITLE)).toHaveAttribute(
    "aria-current",
    "true",
  );
});

test("a task that finishes while you are in a chat is open, finished, when you come back", async ({
  page,
}) => {
  await boot(page);
  const workspace = await openClaudePage(page);
  const title = "Check workspace keyboard access";
  await row(page, title).click();
  await expect(
    workspace.locator(".hws-work-line .luca-followed-tag"),
  ).toHaveText("Working");
  await goToChat(page);
  await finishTask(page, "fixture-claude-working", {
    result: "Finished while you were reading the chat.",
  });
  await page.goBack();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await expect(workspace.locator(".hws-work-line")).toContainText("Finished");
  await expect(workspace.locator(".hws-transcript")).toContainText(
    "Finished while you were reading the chat.",
  );
});

test("back and forward keep the open record", async ({ page }) => {
  await boot(page, seenState);
  const workspace = await openClaudePage(page);
  await row(page, FINISHED_TITLE).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  await goToChat(page);
  await page.goBack();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  await page.goForward();
  await expect(page.getByTestId("harness-workspace")).toHaveCount(0);
  await page.goBack();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  // A fresh app start opens with nothing selected unless a link names one.
  await page.evaluate(() => {
    window.location.hash = "/dashboard";
  });
  await page.reload();
  await expect(page.getByTestId("home-dashboard")).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = "/apps/claude";
  });
  await expect(workspace).toBeVisible();
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toBeVisible();
});

test("a real-sized result reads like a message and scrolls inside the pane", async ({
  page,
}) => {
  const consoleLines = watchConsole(page, "long result");
  await boot(page, (fixture) => {
    seenState(fixture);
    fixture.results = { [FINISHED]: HARNESS_FIXTURE_LONG_RESULT };
  });
  const workspace = await openClaudePage(page);
  await row(page, FINISHED_TITLE).click();
  const transcript = workspace.locator(".hws-transcript");
  await expect(transcript).toContainText("What was wrong");
  // Rendered as markdown, the way a message is: no raw markers on the page.
  await expect(
    transcript.locator("h2", { hasText: "What was wrong" }),
  ).toHaveCount(1);
  await expect(transcript.locator("strong").first()).toContainText(
    "Quiet hours now hold",
  );
  await expect(transcript.locator("pre code")).toContainText("isQuiet");
  await expect(transcript.locator("ol").last()).toContainText(
    "should the default choice",
  );
  expect(await transcript.innerText()).not.toContain("## ");
  expect(await transcript.innerText()).not.toContain("**");
  // It scrolls inside the pane; the page itself does not grow.
  const sizes = await transcript.evaluate((element) => ({
    scroll: element.scrollHeight,
    client: element.clientHeight,
    overflow: getComputedStyle(element).overflowY,
    pageScroll: document.documentElement.scrollHeight,
    pageHeight: window.innerHeight,
  }));
  expect(sizes.scroll).toBeGreaterThan(sizes.client);
  expect(sizes.overflow).toBe("auto");
  expect(sizes.pageScroll).toBeLessThanOrEqual(sizes.pageHeight);
  // Nothing is clipped sideways.
  const clipped = await transcript.evaluate(
    (element) =>
      [...element.querySelectorAll<HTMLElement>("p, li, pre, h2, h3")].filter(
        (each) =>
          each.getBoundingClientRect().right >
          element.getBoundingClientRect().right + 1,
      ).length,
  );
  expect(clipped).toBe(0);
  await waitForAnimations(page);
  await page.screenshot({
    path: test.info().outputPath("wp72-long-result-top.png"),
  });
  await transcript.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const finishedLine = workspace.locator(".hws-work-line");
  await expect(finishedLine).toBeInViewport();
  await expect(finishedLine).toContainText(/^Finished /);
  await expect(
    transcript.locator("li", { hasText: "keep the saved place" }),
  ).toBeInViewport();
  const bottom = workspace.locator(".hws-dock .hws-quiet-line");
  await expect(bottom).toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath("wp72-long-result-end.png"),
  });
  consoleLines();
});

test("a finished record with no session says where to continue", async ({
  page,
}) => {
  await boot(page, seenState);
  const workspace = await openClaudePage(page);
  await row(page, FINISHED_TITLE).click();
  await expect(
    workspace.getByText(
      "This task is done. To keep going, open it in Claude Code.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(workspace).not.toContainText("You can’t send from here");
});

test("the Connection tab says a failed check in its own row, with Try again", async ({
  page,
}) => {
  await boot(page, (fixture) => {
    seenState(fixture);
    fixture.connections = { error: "runtime discovery failed" };
  });
  const workspace = await openClaudePage(page);
  await workspace
    .getByRole("button", { name: "Connection", exact: true })
    .click();
  const information = workspace.locator(".hws-information");
  // No orphan line floating above the rows.
  await expect(information.locator(":scope > .hws-inline-status")).toHaveCount(
    0,
  );
  const claudeRow = information
    .locator(".hws-settings-row")
    .filter({ hasText: "Claude Code on this Mac" });
  await expect(claudeRow).toContainText("Couldn’t check this connection.");
  await expect(claudeRow).toContainText("runtime discovery failed");
  await expect(claudeRow).not.toContainText("Refresh to try again");
  await waitForAnimations(page);
  await page.screenshot({
    path: test.info().outputPath("wp72-connection-not-checked.png"),
  });
  const before = await commandCount(page, "list_runtime_connection_status");
  await page.evaluate((ready) => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.connections = [ready];
  }, READY_CLAUDE);
  await claudeRow
    .getByRole("button", { name: "Try again", exact: true })
    .click();
  await expect
    .poll(() => commandCount(page, "list_runtime_connection_status"))
    .toBeGreaterThan(before);
  await expect(
    workspace.locator(".hws-heading").getByTestId("place-page-state"),
  ).toHaveCount(0);
});

async function openOwnerScreen(page: Page) {
  await boot(page, ownerScreen);
  const workspace = await openClaudePage(page);
  await row(page, OWNER_NAME).click();
  const detail = workspace.locator(".hws-session-detail");
  // As on the owner's screen: the live excerpt, the task working with Stop,
  // and the box for this session, with nothing pinned around it.
  await expect(detail.locator(".hws-detail-head h2")).toHaveText(OWNER_NAME);
  await expect(workspace).not.toContainText(OWNER_TITLE);
  await expect(detail).toContainText(OWNER_LIVE_MESSAGE);
  await expect(detail).toContainText(
    "Showing the latest part of this session.",
  );
  await expect(detail.locator(".hws-work-line .luca-followed-tag")).toHaveText(
    "Working",
  );
  await expect(
    detail.getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  await expect(detail.getByTestId("message-composer")).toBeVisible();
  await expect(detail).not.toContainText("exact session");
  await expect(workspace.locator(".hws-catalogue-foot")).toContainText(
    "On this Mac",
  );
  await expect(
    workspace.locator(
      '.hws-session-groups section:not([aria-label="Automated runs"]) .hws-session-row',
    ),
  ).toHaveCount(48);
  return { workspace, detail };
}

test("the owner's screen: when the list read fails at the finish, the session he watched stays, in the list and the pane", async ({
  page,
}) => {
  const { workspace, detail } = await openOwnerScreen(page);
  await finishOwnerTask(page, "failed");
  await expect(detail.locator(".hws-work-line")).toContainText("Finished");
  // The row he had open is still in the list, still selected.
  await expect(row(page, OWNER_NAME)).toHaveAttribute("aria-current", "true");
  await expect(
    workspace.locator(".hws-catalogue .hws-session-row"),
  ).toHaveCount(48);
  await expect(workspace.locator(".hws-catalogue-foot")).toContainText(
    "Couldn’t read Claude Code’s sessions.",
  );
  // The pane is still that session, now with its final message.
  await expect(detail.locator(".hws-detail-head h2")).toHaveText(OWNER_NAME);
  await expect(detail).toContainText(OWNER_FINAL_MESSAGE);
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toHaveCount(0);
  // The box can't send, so one quiet line stands in its place, with the one
  // useful action.
  const composer = detail.getByTestId("message-composer");
  await expect(composer).toHaveCount(0);
  const note = detail.locator(".hws-dock .hws-quiet-line");
  await expect(note).toContainText(
    "Can’t reach Claude Code’s sessions right now.",
  );
  await expect(
    note.getByRole("button", { name: "Try again", exact: true }),
  ).toBeVisible();
  await waitForAnimations(page);
  await page.screenshot({
    path: test.info().outputPath("wp72-owner-pane-after-finish.png"),
  });
  // The next good read brings it back by itself.
  await page.evaluate((session) => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (!fixture) throw new Error("Fixture is missing.");
    fixture.catalogueError = undefined;
    const owner = fixture.lists.claude_code.sessions.find(
      (each) => each.sessionId === session,
    );
    if (owner)
      Object.assign(owner, {
        liveState: "live",
        routing: "claude_live",
        canSend: true,
        canContinue: false,
      });
  }, OWNER_SESSION);
  await note.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(note).toHaveCount(0);
  await expect(composer.locator("[contenteditable='true']")).toHaveCount(1);
});

for (const how of ["saved", "renewed", "dropped"] as const) {
  test(`the owner's screen: the work stays open when the session is ${how} at the finish`, async ({
    page,
  }) => {
    const { workspace, detail } = await openOwnerScreen(page);
    await finishOwnerTask(page, how);
    await expect(detail.locator(".hws-work-line")).toContainText("Finished");
    if (how === "dropped") {
      // Nothing existing can read one session outside the latest list, so
      // the selection is handed to the task's record, with its result.
      await expect(detail.locator(".hws-detail-head h2")).toHaveText(
        "Fable: long-term design for the Mnemos quiet-hours bug",
      );
      await expect(detail).toContainText(
        "The design note is written, with the two open questions at the end.",
      );
    } else {
      await expect(detail.locator(".hws-detail-head h2")).toHaveText(
        OWNER_NAME,
      );
      await expect(detail).toContainText(OWNER_FINAL_MESSAGE);
    }
    await expect(
      workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
    ).toHaveCount(0);
  });
}

/** Leave for a chat and come back, both through the rail. */
async function awayThroughTheRail(page: Page, whileAway?: () => Promise<void>) {
  await page.getByTestId("rail-message-luca").click();
  await expect(page.getByTestId("harness-workspace")).toHaveCount(0);
  await whileAway?.();
  await page
    .getByTestId("rail-home-app:claude")
    .getByRole("button", { name: /^Claude Code/ })
    .click();
  await expect(page.getByTestId("harness-workspace")).toBeVisible();
}

test("through the rail: a finished record is open again when you come back", async ({
  page,
}) => {
  await boot(page, seenState);
  const workspace = await openClaudePage(page);
  await row(page, FINISHED_TITLE).click();
  await expect(workspace.locator(".hws-transcript")).toContainText(
    FINISHED_RESULT,
  );
  await awayThroughTheRail(page);
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  await expect(workspace.locator(".hws-transcript")).toContainText(
    FINISHED_RESULT,
  );
  // The address names it again.
  await expect.poll(() => page.url()).toContain(`task=${FINISHED}`);
});

test("through the rail: a task that finished while you were away is open, finished", async ({
  page,
}) => {
  await boot(page);
  const workspace = await openClaudePage(page);
  const title = "Check workspace keyboard access";
  await row(page, title).click();
  await expect(
    workspace.locator(".hws-work-line .luca-followed-tag"),
  ).toHaveText("Working");
  await awayThroughTheRail(page, () =>
    finishTask(page, "fixture-claude-working", {
      result: "Finished while you were in Luca’s chat.",
    }),
  );
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(title);
  await expect(workspace.locator(".hws-work-line")).toContainText("Finished");
  await expect(workspace.locator(".hws-transcript")).toContainText(
    "Finished while you were in Luca’s chat.",
  );
});

test("through the rail: after a community switch nothing is restored", async ({
  page,
}) => {
  // A second community beside the mock's own, added after the bridge's seed
  // (which writes the list), with every write of the active one recorded.
  await boot(page, seenState, (target) =>
    target.addInitScript(() => {
      const list = JSON.parse(
        localStorage.getItem("buzz-communities") ?? "[]",
      ) as Array<{ id: string; pubkey?: string }>;
      if (!list.some((each) => each.id === "wp72-other"))
        list.push({
          id: "wp72-other",
          name: "Other",
          relayUrl: "ws://localhost:3001",
          addedAt: "2026-12-03T00:00:00.000Z",
          pubkey: list[0]?.pubkey,
        } as { id: string; pubkey?: string });
      localStorage.setItem("buzz-communities", JSON.stringify(list));
      const writes: string[] = [];
      Object.assign(window, { __WP72_ACTIVE_WRITES__: writes });
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (key === "buzz-active-community-id") writes.push(value);
        return setItem.call(this, key, value);
      };
      // Luca's personal-home gate sends the app straight back home after any
      // switch. The home follows the active community here (the same seam as
      // the avatar spec), so the switch lands and the community remounts.
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key: string) {
        return getItem.call(
          this,
          key === "luca-personal-home-tenancy.v1"
            ? "buzz-active-community-id"
            : key,
        );
      };
    }),
  );
  const home = await page.evaluate(() =>
    localStorage.getItem("buzz-active-community-id"),
  );
  if (!home) throw new Error("The seeded community is missing.");
  const active = () =>
    page.evaluate(() => localStorage.getItem("buzz-active-community-id"));
  const workspace = await openClaudePage(page);
  await row(page, FINISHED_TITLE).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(
    FINISHED_TITLE,
  );
  // Switch away through the avatar's menu, let it land, then switch back.
  const gate = page.getByTestId("community-switch-gate");
  await page.getByTestId("shell-profile-avatar-button").click();
  await page.getByTestId("shell-community-switch-wp72-other").click();
  await expect.poll(active).toBe("wp72-other");
  await expect(gate).toHaveCount(0, { timeout: 15_000 });
  await page.getByTestId("shell-profile-avatar-button").click();
  await page.getByTestId(`shell-community-switch-${home}`).click();
  await expect.poll(active).toBe(home);
  await expect(gate).toHaveCount(0, { timeout: 15_000 });
  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { __WP72_ACTIVE_WRITES__?: string[] })
          .__WP72_ACTIVE_WRITES__,
    ),
  ).toEqual(["wp72-other", home]);
  // Back home, away from the page, then in through the rail.
  await page.evaluate(() => {
    window.location.hash = "/dashboard";
  });
  await expect(workspace).toHaveCount(0);
  await page
    .getByTestId("rail-home-app:claude")
    .getByRole("button", { name: /^Claude Code/ })
    .click();
  await expect(workspace).toBeVisible();
  await expect(
    workspace.getByRole("heading", { name: "Your Claude Code workspace" }),
  ).toBeVisible();
  await expect(page).not.toHaveURL(/task=/);
  await expect(row(page, FINISHED_TITLE)).not.toHaveAttribute(
    "aria-current",
    "true",
  );
});

// ── Round five ─────────────────────────────────────────────────────────────

const LEFT_TITLE = "Review native workspace layout";
const LEFT_KEY = "stable-fixture-claude-live";
const GONE_SENTENCE = "This session is no longer in Claude Code’s list.";

/** While away: the session leaves (or the read fails), and the list is stale. */
async function changeWhileAway(
  page: Page,
  change: { remove?: boolean; fail?: string; hold?: boolean },
) {
  await page.evaluate(
    async ({ key, remove, fail, hold }) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (!fixture) throw new Error("Fixture is missing.");
      if (remove)
        fixture.lists.claude_code.sessions =
          fixture.lists.claude_code.sessions.filter(
            (session) => session.selectionKey !== key,
          );
      if (fail) fixture.catalogueError = fail;
      fixture.listHeld = Boolean(hold);
      // The remembered list is old by now: coming back reads it fresh.
      await (
        window as typeof window & {
          __BUZZ_E2E_QUERY_CLIENT__?: {
            invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
          };
        }
      ).__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries({
        queryKey: ["harness-sessions"],
      });
    },
    { key: LEFT_KEY, ...change },
  );
}

async function releaseList(page: Page) {
  await page.evaluate(() => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.listHeld = false;
  });
}

test("guard: a session that left while you were away is called gone only after a fresh read answers without it", async ({
  page,
}) => {
  await boot(page);
  const workspace = await openClaudePage(page);
  await row(page, LEFT_TITLE).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(LEFT_TITLE);
  const before = await commandCount(page, "list_harness_sessions");
  await awayThroughTheRail(page, () =>
    changeWhileAway(page, { remove: true, hold: true }),
  );
  // The fresh read is in flight: the remembered copy alone says nothing.
  await expect
    .poll(() => commandCount(page, "list_harness_sessions"))
    .toBeGreaterThan(before);
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(LEFT_TITLE);
  await page.waitForTimeout(400);
  await expect(workspace.getByText(GONE_SENTENCE)).toHaveCount(0);
  await expect(row(page, LEFT_TITLE)).toHaveAttribute("aria-current", "true");
  // It answers without the session: now it says so, title kept.
  await releaseList(page);
  await expect(row(page, LEFT_TITLE)).toHaveCount(0);
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(LEFT_TITLE);
  await expect(workspace.locator(".hws-session-detail")).toContainText(
    GONE_SENTENCE,
  );
});

test("guard: when the fresh read on coming back fails, the session stays as it was", async ({
  page,
}) => {
  await boot(page);
  const workspace = await openClaudePage(page);
  await row(page, LEFT_TITLE).click();
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(LEFT_TITLE);
  const before = await commandCount(page, "list_harness_sessions");
  await awayThroughTheRail(page, () =>
    changeWhileAway(page, {
      remove: true,
      fail: "The connected session catalogue changed while listing.",
    }),
  );
  await expect
    .poll(() => commandCount(page, "list_harness_sessions"))
    .toBeGreaterThan(before);
  await expect(workspace.locator(".hws-catalogue-foot")).toContainText(
    "Couldn’t read Claude Code’s sessions.",
  );
  await expect(workspace.locator(".hws-detail-head h2")).toHaveText(LEFT_TITLE);
  await expect(workspace.getByText(GONE_SENTENCE)).toHaveCount(0);
  await expect(row(page, LEFT_TITLE)).toHaveAttribute("aria-current", "true");
});

const LIST_REASON =
  "The connected session catalogue changed while listing, so this read stopped before it reached every saved session on this Mac.";

test("a failed list read that keeps its rows says why, with its own Try again", async ({
  page,
}) => {
  const report = watchConsole(page, "list failure");
  await boot(page);
  const workspace = await openClaudePage(page);
  await expect(row(page, LEFT_TITLE)).toHaveCount(1);
  await page.evaluate((reason) => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.catalogueError = reason;
  }, LIST_REASON);
  await workspace.getByRole("button", { name: "Refresh sessions" }).click();
  const foot = workspace.locator(".hws-catalogue-foot");
  await expect(foot).toContainText("Couldn’t read Claude Code’s sessions.");
  // The rows stay; the list's own error block does not replace them.
  await expect(row(page, LEFT_TITLE)).toHaveCount(1);
  await expect(workspace.locator(".hws-empty-list")).toHaveCount(0);
  // Try again beside the line: the refresh's own action.
  const retry = foot.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeEnabled();
  // The reason: one faint line, cut with an ellipsis, the full text kept.
  const reason = foot.locator(".hws-foot-reason");
  await expect(reason).toHaveText(LIST_REASON);
  await expect(reason).toHaveAttribute("title", LIST_REASON);
  const cut = await reason.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      whiteSpace: style.whiteSpace,
      textOverflow: style.textOverflow,
      cut: element.scrollWidth > element.clientWidth,
    };
  });
  expect(cut.whiteSpace).toBe("nowrap");
  expect(cut.textOverflow).toBe("ellipsis");
  expect(cut.cut).toBe(true);
  // Announced once: one alert, with the reason in it.
  const alerts = page
    .getByRole("alert")
    .filter({ hasText: "Couldn’t read Claude Code’s sessions." });
  await expect(alerts).toHaveCount(1);
  await expect(alerts.first()).toContainText(
    "Couldn’t read Claude Code’s sessions.",
  );
  await expect(alerts.first()).toContainText(LIST_REASON);
  await waitForAnimations(page);
  await page.mouse.move(1000, 400);
  await page.screenshot({
    path: test.info().outputPath("wp72-list-footer-failed-read.png"),
  });
  // Reaching Try again by keyboard shows the whole reason.
  await retry.focus();
  await expect(reason).toHaveCSS("white-space", "normal");
  // While reading, Try again waits; the line stays.
  await page.evaluate(() => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (fixture) fixture.listHeld = true;
  });
  await retry.click();
  await expect(retry).toBeDisabled();
  await expect(foot).toContainText("Couldn’t read Claude Code’s sessions.");
  // A good read: the line, its Try again and the reason go.
  await page.evaluate(() => {
    const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
    if (!fixture) return;
    fixture.catalogueError = undefined;
    fixture.listHeld = false;
  });
  await expect(foot).not.toContainText("Couldn’t read");
  await expect(foot.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(reason).toHaveCount(0);
  expect(report()).toEqual([]);
});

for (const failure of ["failed", "empty"] as const) {
  test(`the Connection tab: a ${failure} check after a good one keeps the answer and says so`, async ({
    page,
  }) => {
    await boot(page, (fixture) => {
      seenState(fixture);
      fixture.connections = [READY_CLAUDE];
    });
    const workspace = await openClaudePage(page);
    const heading = workspace.locator(".hws-heading");
    const banner = workspace.locator(".hws-connection-warning");
    await workspace
      .getByRole("button", { name: "Connection", exact: true })
      .click();
    const runtime = workspace
      .locator(".hws-information .hws-settings-row")
      .filter({ hasText: "Ready for new tasks" });
    const line = "Couldn’t check just now. Showing the last answer.";
    const state = heading.getByTestId("place-page-state");
    await expect(runtime).toHaveCount(1);
    await expect(runtime).not.toContainText(line);
    await expect(state).toHaveCount(0);
    // The next check doesn't answer.
    await page.evaluate((how) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture)
        fixture.connections =
          how === "empty" ? [] : { error: "runtime discovery failed" };
    }, failure);
    const before = await commandCount(page, "list_runtime_connection_status");
    await workspace
      .getByRole("button", { name: "Refresh", exact: true })
      .click();
    await expect
      .poll(() => commandCount(page, "list_runtime_connection_status"))
      .toBeGreaterThan(before);
    // The row keeps the last good answer, with one line and Try again.
    await expect(runtime).toContainText(line);
    await expect(runtime).toContainText("Ready for new tasks");
    const retry = runtime.getByRole("button", { name: "Try again" });
    await expect(retry).toBeEnabled();
    // No header or banner change for this case.
    await expect(state).toHaveCount(0);
    await expect(heading).not.toContainText("Couldn’t check");
    await expect(banner).toHaveCount(0);
    if (failure === "failed") {
      await waitForAnimations(page);
      await page.mouse.move(1000, 800);
      await page.screenshot({
        path: test.info().outputPath("wp72-connection-failed-after-good.png"),
      });
    }
    // A check that answers: the line goes.
    await page.evaluate((ready) => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.connections = [ready];
    }, READY_CLAUDE);
    await retry.click();
    await expect(runtime).not.toContainText(line);
    await expect(
      runtime.getByRole("button", { name: "Try again" }),
    ).toHaveCount(0);
    await expect(state).toHaveCount(0);
  });
}

// ── WP-74: the app page is a chat ──────────────────────────────────────────

const CHAT_SESSION = "fixture-session-wp74-live";
const CANNOT_SEND_TITLE = "Tighten the release notes";
const CANNOT_SEND_REASON =
  "The saved native permission policy is unknown. Review this session in Claude Code.";
const CHAT_TITLE = "Quiet hours drop the morning summary";
const CHAT_TURNS: Array<["user" | "assistant", string]> = [
  [
    "user",
    "The morning summary didn’t arrive today. Quiet hours ended at 7 and nothing came. Can you find out why?",
  ],
  [
    "assistant",
    "I’ll start with the scheduler. The summary job is scheduled at 6:45, inside quiet hours, so it’s held until they end.",
  ],
  ["user", "Held, or dropped?"],
  [
    "assistant",
    "Dropped. When quiet hours end, the held jobs are released, but the release only looks at jobs created in the last hour. The summary was created at 6:45 the night before, so it falls outside that window and is never sent.\n\nTwo ways to fix it:\n\n1. Release every held job when quiet hours end, whatever its age.\n2. Create the summary job at the end of quiet hours instead of before them.",
  ],
  [
    "user",
    "The second one. The summary should describe the morning, not the night.",
  ],
  [
    "assistant",
    "Agreed. I’ve moved the job’s creation to the end of quiet hours and added a test that runs a full night: quiet hours from 22:00 to 07:00, and the summary arrives at 07:00 with the night’s messages in it.",
  ],
  ["user", "Does anything else read that one-hour window?"],
  [
    "assistant",
    "Yes, one place: the reminder digest uses the same release, with the same window. It hasn’t failed yet because reminders are never older than an hour. I left it alone and wrote it down in the note, so the choice is yours.",
  ],
  ["user", "Leave it. Run the whole suite before you finish."],
  [
    "assistant",
    "Done. All 412 tests pass, including the new overnight one. The change is in `scheduler/quietHours.ts` and the test sits beside it.",
  ],
];

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();
/** Noon yesterday, so the row says "Yesterday" whatever the hour now. */
function yesterdayNoon() {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
    12,
  ).toISOString();
}

/**
 * A page as it looks in use: a long session open now with a real title,
 * sessions with titles and without, a running task, a finished record, and
 * automated runs, some listed and some beyond the list.
 */
const chatState: Shape = (fixture) => {
  const base = fixture.lists.claude_code.sessions[0];
  if (!base) throw new Error("Fixture session is missing.");
  const live = {
    ...base,
    selectionKey: "stable-wp74-live",
    sessionId: CHAT_SESSION,
    title: CHAT_TITLE,
    titled: true,
    workspace: "mnemos",
    workingFolder: "/synthetic/harness/mnemos",
    updatedAt: minutesAgo(4),
  };
  const untitledLive = {
    ...base,
    selectionKey: "stable-wp74-untitled",
    sessionId: "fixture-session-wp74-untitled",
    title: "Claude Code session 95695a4c",
    titled: undefined,
    workspace: "prompt-ghost",
    workingFolder: "/synthetic/harness/prompt-ghost",
    updatedAt: minutesAgo(40),
  };
  const saved = (
    index: number,
    title: string,
    folder: string,
    minutes: number,
    titled = true,
  ) => ({
    ...base,
    selectionKey: `stable-wp74-saved-${index}`,
    sessionId: `fixture-session-wp74-saved-${index}`,
    title,
    titled: titled || undefined,
    workspace: folder,
    workingFolder: `/synthetic/harness/${folder}`,
    routing: "saved_claude" as const,
    liveState: "saved" as const,
    canSend: false,
    canContinue: true,
    latestTaskId: null,
    updatedAt: minutesAgo(minutes),
  });
  const automated = (index: number, folder: string, minutes: number) => ({
    ...saved(10 + index, "claude -p", folder, minutes, false),
    automated: true,
  });
  fixture.lists.claude_code = {
    ...fixture.lists.claude_code,
    automatedCount: 9,
    sessions: [
      live,
      untitledLive,
      {
        ...saved(
          1,
          "Move the landing page to the new grid",
          "polyphonic-landing",
          0,
        ),
        updatedAt: yesterdayNoon(),
      },
      saved(2, "Untitled", "luca-agent-network-v1", 60 * 24 * 3, false),
      {
        ...saved(3, CANNOT_SEND_TITLE, "polyphonic", 60 * 24 * 16),
        // The app's own sentence is for engineers; the page never draws it.
        canContinue: false,
        reason: CANNOT_SEND_REASON,
      },
      automated(1, "nightly-digest", 60 * 5),
      automated(2, "nightly-digest", 60 * 29),
    ],
  };
  fixture.transcripts[CHAT_SESSION] = {
    sessionId: CHAT_SESSION,
    title: CHAT_TITLE,
    messages: CHAT_TURNS.map(([role, text]) => ({ role, text })),
    truncated: false,
    usage: null,
  };
  fixture.transcripts["fixture-session-wp74-saved-3"] = {
    sessionId: "fixture-session-wp74-saved-3",
    title: CANNOT_SEND_TITLE,
    messages: [
      { role: "user", text: "Tighten the release notes to one screen." },
      {
        role: "assistant",
        text: "Done: the notes fit one screen, with the fixes grouped by where you’ll notice them.",
      },
    ],
    truncated: false,
    usage: null,
  };
  fixture.transcripts["fixture-session-wp74-untitled"] = {
    sessionId: "fixture-session-wp74-untitled",
    title: "",
    messages: [
      { role: "user", text: "Make the ghost’s eyes follow the pointer." },
      {
        role: "assistant",
        text: "The eyes follow the pointer now, eased so they don’t snap.",
      },
    ],
    truncated: false,
    usage: null,
  };
  const [working] = fixture.tasks;
  fixture.tasks = [
    {
      ...working,
      summary: "Check keyboard access across the settings pages",
      workingFolder: "/synthetic/harness/polyphonic",
      startedAt: minutesAgo(12),
      updatedAt: minutesAgo(1),
    },
    {
      ...finishedTask(fixture),
      startedAt: minutesAgo(60 * 3),
      updatedAt: minutesAgo(60 * 2),
      completedAt: minutesAgo(60 * 2),
    },
  ];
  fixture.results = { [FINISHED]: FINISHED_RESULT };
  fixture.connections = [READY_CLAUDE];
};

function stillPath(name: string) {
  const folder = process.env.WP74_STILLS;
  return folder ? `${folder}/${name}` : test.info().outputPath(name);
}

/** Nothing focused, nothing hovered, nothing moving. */
async function settle(page: Page) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  await page.mouse.move(2, 2);
  await waitForAnimations(page);
  await page.waitForTimeout(250);
}

async function still(page: Page, name: string) {
  await settle(page);
  await page.screenshot({ path: stillPath(name) });
}

/** One measured fact for the report, in a line the log can be read for. */
function report(key: string, value: unknown) {
  console.log(`WP74 ${key} ${JSON.stringify(value)}`);
}

const OLD_WORDS = ["Native", "routing", "exact session", "queue"];
async function oldWords(page: Page, state: string) {
  const text = (
    await page.getByTestId("harness-workspace").innerText()
  ).toLowerCase();
  const found = OLD_WORDS.filter((word) => text.includes(word.toLowerCase()));
  report(`old_sentences_found:${state}`, found);
  return found;
}

/** The pane's geometry: the column of words against the box under it. */
async function geometry(page: Page) {
  return page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>(".hws-conversation");
    const column = pane?.querySelector<HTMLElement>(".hws-column");
    const footer = pane?.querySelector<HTMLElement>(
      ".hws-composer footer[data-luca-reading-plane]",
    );
    const box = pane?.querySelector<HTMLElement>(
      '[data-testid="message-composer"]',
    );
    const scroller = pane?.querySelector<HTMLElement>(".hws-transcript");
    const dock = pane?.querySelector<HTMLElement>(".hws-dock");
    if (!pane || !column || !footer || !box || !scroller || !dock)
      throw new Error("The pane is missing a part.");
    const c = column.getBoundingClientRect();
    const f = footer.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const p = pane.getBoundingClientRect();
    // Words drawn around the box, other than what the person types.
    const walker = document.createTreeWalker(dock, NodeFilter.SHOW_TEXT);
    const fixed: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !node.textContent?.trim() ||
        parent?.closest('[contenteditable], .sr-only, [aria-hidden="true"]')
      )
        continue;
      fixed.push(node.textContent.trim());
    }
    const round = (value: number) => Math.round(value * 100) / 100;
    return {
      columnLeft: round(c.left),
      columnRight: round(c.right),
      boxLeft: round(f.left),
      boxRight: round(f.right),
      pillLeft: round(b.left),
      pillRight: round(b.right),
      edges: {
        left: round(Math.abs(c.left - f.left)),
        right: round(Math.abs(c.right - f.right)),
      },
      boxBottomGap: round(p.bottom - b.bottom),
      fixed,
      atNewest:
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2,
      overflows: scroller.scrollHeight > scroller.clientHeight,
    };
  });
}

test.describe("WP-74: the app page is a chat", () => {
  test.use({ viewport: { width: 1311, height: 995 } });

  test("an open session: one column, the box at the foot, nothing around it", async ({
    page,
  }) => {
    const lines = watchConsole(page, "wp74 open session");
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    const transcript = workspace.locator(".hws-transcript");
    await expect(transcript).toContainText("All 412 tests pass");
    await expect(workspace.getByTestId("message-composer")).toBeVisible();
    // The box asks in the app's name, and the row under it isn't drawn.
    await expect(
      workspace.locator(".hws-composer [data-placeholder]").first(),
    ).toHaveAttribute("data-placeholder", "Message Claude Code…");
    await expect(workspace.getByTestId("message-composer-toolbar")).toHaveCount(
      0,
    );
    await expect(workspace.getByTestId("message-composer-add")).toHaveCount(0);
    await expect(workspace.getByTestId("record-audio")).toHaveCount(0);
    // No line at the top of the messages, no live line, no notes.
    await expect(workspace.locator(".hws-transcript-origin")).toHaveCount(0);
    await expect(workspace.locator(".hws-work-line")).toHaveCount(0);
    // Messages wear the chat's own type and plate, with a label kept for
    // screen readers.
    const own = workspace
      .locator('.hws-turn[data-role="own"] .hws-plate')
      .first();
    const ownStyle = await own.evaluate((element) => {
      const style = getComputedStyle(element);
      const probe = document.createElement("div");
      probe.style.background = "var(--mn-plate-strong)";
      document.body.append(probe);
      const plate = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        background: style.backgroundColor,
        plate,
        radius: style.borderRadius,
      };
    });
    expect(ownStyle.background).toBe(ownStyle.plate);
    report("own_plate", ownStyle);
    const body = await workspace
      .locator('.hws-turn[data-role="other"] .type-body')
      .first()
      .evaluate((element) => getComputedStyle(element).fontSize);
    report("other_body_font_size", body);
    await expect(workspace.locator(".hws-turn h3.sr-only").first()).toHaveText(
      "You",
    );
    const at1311 = await geometry(page);
    report("geometry_1311", at1311);
    expect(at1311.overflows).toBe(true);
    expect(at1311.atNewest).toBe(true);
    expect(at1311.edges.left).toBeLessThanOrEqual(0.5);
    expect(at1311.edges.right).toBeLessThanOrEqual(0.5);
    expect(at1311.fixed).toEqual([]);
    report("box_bottom_gap_px", at1311.boxBottomGap);
    // With no row under it, the box rests on the footer's own 0.75rem: no
    // empty band kept for a toolbar this page doesn't draw.
    expect(at1311.boxBottomGap).toBeLessThan(20);
    await oldWords(page, "open-session");
    await still(page, "01-open-session-at-rest-1311.png");

    // Scrolled up to read, by the person's own wheel, a new message doesn't
    // pull you down…
    await transcript.hover();
    await page.mouse.wheel(0, -5000);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBe(0);
    await page.evaluate((sessionId) => {
      window.__BUZZ_E2E_HARNESS_DASHBOARD__?.transcripts[
        sessionId
      ]?.messages.push({
        role: "assistant",
        text: "One more thing: the note now says which window the release uses.",
      });
    }, CHAT_SESSION);
    await expect(transcript).toContainText("which window the release uses", {
      timeout: 10_000,
    });
    const stayed = await transcript.evaluate((element) => element.scrollTop);
    report("stays_put_when_scrolled_up", stayed === 0);
    expect(stayed).toBe(0);
    // …and at the bottom, it keeps you there.
    await transcript.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await page.evaluate((sessionId) => {
      window.__BUZZ_E2E_HARNESS_DASHBOARD__?.transcripts[
        sessionId
      ]?.messages.push({
        role: "assistant",
        text: "And the reminder digest is listed in the note’s open questions.",
      });
    }, CHAT_SESSION);
    await expect(transcript).toContainText("reminder digest is listed", {
      timeout: 10_000,
    });
    // Waits on the thing itself: the pane at its newest line.
    await expect.poll(async () => (await geometry(page)).atNewest).toBe(true);
    report("follows_when_at_bottom", (await geometry(page)).atNewest);

    await page.setViewportSize({ width: 900, height: 995 });
    await transcript.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const at900 = await geometry(page);
    report("geometry_900", at900);
    expect(at900.edges.left).toBeLessThanOrEqual(0.5);
    expect(at900.edges.right).toBeLessThanOrEqual(0.5);
    await still(page, "02-open-session-at-rest-900.png");
    expect(lines()).toEqual([]);
  });

  test("the box in a light window", async ({ page }) => {
    await boot(page, chatState);
    const toggle = page.getByRole("button", {
      name: "Switch to light appearance",
      exact: true,
    });
    if (await toggle.count()) await toggle.click();
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    await still(page, "03-open-session-light-1311.png");
  });

  test("a new task: the folder is one chip, and Send waits for it", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await workspace
      .getByRole("button", { name: "New task", exact: true })
      .first()
      .click();
    const chip = workspace.locator(".hws-folder-picker");
    await expect(chip).toHaveText("Choose a folder");
    const send = workspace.getByTestId("send-message");
    // The box is typable from the first moment and asks in the app's name;
    // only Send waits for the folder.
    await expect(
      workspace.locator(".hws-composer [data-placeholder]").first(),
    ).toHaveAttribute("data-placeholder", "Message Claude Code…");
    const editor = workspace
      .locator('.hws-composer [contenteditable="true"]')
      .first();
    await expect(editor).toBeVisible();
    // The chip is the row's only control: no attach menu, no microphone.
    const toolbar = workspace.getByTestId("message-composer-toolbar");
    await expect(toolbar.locator("button")).toHaveCount(1);
    await expect(workspace.locator(".hws-detail-head p")).toHaveCount(0);
    const gap = (await geometry(page)).boxBottomGap;
    report("box_bottom_gap_px_new_task", gap);
    const words = "Check the quiet-hours change against the reminder digest.";
    await editor.click();
    await page.keyboard.type(words);
    await expect(editor).toHaveText(words);
    await expect(send).toBeDisabled();
    await still(page, "04-new-task-no-folder-typed-1311.png");
    // Return with no folder loses nothing and goes to the chip, saying nothing.
    const textBefore = await workspace.locator(".hws-detail-inner").innerText();
    // The still above set focus down; the person is still in the box.
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(chip).toBeFocused();
    await expect(editor).toHaveText(words);
    await expect(workspace.locator(".hws-turn")).toHaveCount(0);
    expect(await workspace.locator(".hws-detail-inner").innerText()).toBe(
      textBefore,
    );
    report("return_without_folder", {
      chip_focused: true,
      words_kept: true,
      new_text: false,
    });
    // Shot with the focus left where Return put it, on the chip.
    await page.mouse.move(2, 2);
    await waitForAnimations(page);
    await page.waitForTimeout(250);
    await expect(chip).toBeFocused();
    await page.screenshot({
      path: stillPath("04b-new-task-return-no-folder-1311.png"),
    });
    await chip.click();
    await expect(chip).toHaveText("new-project");
    await expect(chip).toHaveAttribute(
      "title",
      "/synthetic/harness/new-project",
    );
    await expect(editor).toHaveText(words);
    await expect(send).toBeEnabled();
    await still(page, "05-new-task-with-folder-1311.png");
    await page.setViewportSize({ width: 900, height: 995 });
    await still(page, "06-new-task-with-folder-900.png");
    await oldWords(page, "new-task");
  });

  test("after Send: your bubble at once, Sending, Delivered, then the session's copy", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    const text =
      "Good. Push it to the working branch and tell me when it’s up.";
    const editor = workspace.locator('[contenteditable="true"]').first();
    await editor.fill(text);
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.sendHeld = true;
    });
    // From the click to the bubble on the page, measured in the page.
    const elapsed = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const send = document.querySelector<HTMLButtonElement>(
            '.hws [data-testid="send-message"]',
          );
          if (!send) throw new Error("Send is missing.");
          const started = performance.now();
          const seen = () =>
            document.querySelector(
              '.hws-turn[data-role="own"] .hws-own-status[data-status="sending"]',
            );
          const observer = new MutationObserver(() => {
            if (!seen()) return;
            observer.disconnect();
            resolve(Math.round(performance.now() - started));
          });
          observer.observe(document.body, { childList: true, subtree: true });
          send.click();
        }),
    );
    report("own_bubble_ms_after_send", elapsed);
    const own = workspace.locator('.hws-turn[data-role="own"]').last();
    await expect(own).toContainText(text);
    await expect(own.locator(".hws-own-status")).toHaveText("Sending…");
    await expect(editor).toHaveText("");
    await expect(workspace.locator(".hws-work-line")).toHaveCount(0);
    await still(page, "07-sent-sending-1311.png");
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.sendHeld = false;
    });
    await expect(own.locator(".hws-own-status")).toHaveText("Delivered");
    const line = workspace.locator(".hws-work-line");
    // Nothing more than Delivered is proven (WP-80, Decided 4): no line, and
    // the bubble says it.
    await expect(line).toHaveCount(0);
    await expect(own.locator(".hws-own-status")).toHaveAttribute(
      "data-status",
      "delivered",
    );
    await expect(own.locator(".hws-own-status")).toBeVisible();
    await still(page, "08-sent-delivered-1311.png");
    await oldWords(page, "delivered");
    // The session's own copy arrives in a later read and replaces yours.
    await page.evaluate(
      ({ sessionId, text }) => {
        window.__BUZZ_E2E_HARNESS_DASHBOARD__?.transcripts[
          sessionId
        ]?.messages.push({ role: "user", text });
      },
      { sessionId: CHAT_SESSION, text },
    );
    await expect(workspace.locator(".hws-own-status")).toHaveCount(0, {
      timeout: 10_000,
    });
    const copies = await workspace
      .locator(".hws-turn")
      .filter({ hasText: text })
      .count();
    report("duplicate_after_arrival", copies !== 1);
    expect(copies).toBe(1);
    await still(page, "09-sent-copy-arrived-1311.png");
    // Its answer arrives: nothing is in flight, so the line goes.
    await page.evaluate((sessionId) => {
      window.__BUZZ_E2E_HARNESS_DASHBOARD__?.transcripts[
        sessionId
      ]?.messages.push({
        role: "assistant",
        text: "Pushed to the working branch. It’s up.",
      });
    }, CHAT_SESSION);
    await expect(workspace.locator(".hws-work-line")).toHaveCount(0, {
      timeout: 10_000,
    });
  });

  test("a failed send keeps your words, says Not delivered, and Try again sends them", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    // The other app turns it away.
    await page.evaluate((sessionId) => {
      const session =
        window.__BUZZ_E2E_HARNESS_DASHBOARD__?.lists.claude_code.sessions.find(
          (each) => each.sessionId === sessionId,
        );
      if (session) session.canSend = false;
    }, CHAT_SESSION);
    const text = "Also add the overnight test to the release checklist.";
    const editor = workspace.locator('[contenteditable="true"]').first();
    await editor.fill(text);
    await workspace.getByTestId("send-message").click();
    const own = workspace.locator('.hws-turn[data-role="own"]').last();
    await expect(own).toContainText(text);
    const status = own.locator(".hws-own-status");
    await expect(status).toContainText("Not delivered");
    await expect(
      status.getByRole("button", { name: "Try again" }),
    ).toBeVisible();
    // The words are kept once, in the bubble; the box is clear.
    await expect(editor).toHaveText("");
    // The fade over the foot starts at this page's box, below the last line:
    // "Not delivered · Try again" is sharp, and Try again is what a click
    // at its centre reaches.
    await waitForAnimations(page);
    const foot = await page.evaluate(() => {
      const veil = document.querySelector<HTMLElement>(
        ".hws-dock .luca-conversation-veil-bottom.luca-scroll-edge",
      );
      const line = [
        ...document.querySelectorAll<HTMLElement>(
          '.hws-turn[data-role="own"] .hws-own-status',
        ),
      ].at(-1);
      const retry = line?.querySelector<HTMLElement>("button");
      const box = document
        .querySelector<HTMLElement>(
          '.hws-conversation [data-testid="message-composer"]',
        )
        ?.getBoundingClientRect();
      const dock = veil?.closest<HTMLElement>(".hws-dock");
      if (!veil || !dock || !line || !retry || !box) return null;
      const edge = veil.getBoundingClientRect();
      // The fade's top is the box's top: the veil's own measure, less 3rem.
      const rem = Number.parseFloat(
        getComputedStyle(document.documentElement).fontSize,
      );
      const r = retry.getBoundingClientRect();
      const hit = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2,
      );
      return {
        edgeBoxTop: getComputedStyle(veil)
          .getPropertyValue("--edge-box-top")
          .trim(),
        dockTop: dock.getBoundingClientRect().top,
        fadeTop: edge.bottom - (edge.height - 3 * rem),
        composerTop: box.top,
        lineBottom: line.getBoundingClientRect().bottom,
        retryHit: Boolean(hit && retry.contains(hit)),
      };
    });
    report("failed_send_foot", foot);
    expect(foot).not.toBeNull();
    expect(foot?.edgeBoxTop).toBe("calc(100% - 3rem)");
    expect(
      Math.abs((foot?.fadeTop ?? 0) - (foot?.dockTop ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((foot?.fadeTop ?? 0) - (foot?.composerTop ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(foot?.fadeTop ?? 0).toBeGreaterThanOrEqual(foot?.lineBottom ?? 1e9);
    expect(foot?.retryHit).toBe(true);
    await still(page, "10-send-failed-1311.png");
    await page.evaluate((sessionId) => {
      const session =
        window.__BUZZ_E2E_HARNESS_DASHBOARD__?.lists.claude_code.sessions.find(
          (each) => each.sessionId === sessionId,
        );
      if (session) session.canSend = true;
    }, CHAT_SESSION);
    await status.getByRole("button", { name: "Try again" }).click();
    await expect(
      workspace.locator('.hws-turn[data-role="own"] .hws-own-status').last(),
    ).toHaveText("Delivered");
    // Nothing more is proven yet (WP-80, Decided 4): the bubble says it.
    await expect(workspace.locator(".hws-work-line")).toHaveCount(0);
    await expect(
      workspace.locator('.hws-turn[data-role="own"] .hws-own-status').last(),
    ).toBeVisible();
    await expect(
      workspace.locator(".hws-turn").filter({ hasText: text }),
    ).toHaveCount(1);
  });

  test("a finished task's record, and the line in the box's place", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, FINISHED_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      FINISHED_RESULT,
    );
    // One sentence, one home: the line in the box's place, nothing above.
    await expect(workspace.locator(".hws-transcript-origin")).toHaveCount(0);
    await expect(workspace.locator(".hws-detail-inner")).not.toContainText(
      "not the whole session",
    );
    await expect(workspace.locator(".hws-dock .hws-quiet-line")).toHaveText(
      "This task is done. To keep going, open it in Claude Code.",
    );
    await expect(workspace.locator(".hws-work-line")).toContainText(
      /^Finished /,
    );
    await expect(workspace.getByTestId("message-composer")).toHaveCount(0);
    await oldWords(page, "finished-record");
    await still(page, "11-finished-task-record-1311.png");
  });

  test("a session that can't be messaged says one plain line, never the app's own reason", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CANNOT_SEND_TITLE).click();
    await expect(workspace.locator(".hws-dock .hws-quiet-line")).toHaveText(
      "You can’t send from here. Continue in Claude Code.",
    );
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "the notes fit one screen",
    );
    await expect(workspace.getByTestId("message-composer")).toHaveCount(0);
    await expect(workspace).not.toContainText(CANNOT_SEND_REASON);
    expect(await oldWords(page, "cannot-send")).toEqual([]);
    await still(page, "16-cannot-be-messaged-1311.png");
  });

  test("the list: names, times, words, and the automated runs", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    const list = workspace.locator(".hws-catalogue");
    // Real titles; untitled sessions by their folder; never a made-up name.
    await expect(row(page, CHAT_TITLE)).toBeVisible();
    await expect(list).not.toContainText("Claude Code session");
    await expect(list).not.toContainText("Untitled");
    const untitled = list
      .locator(".hws-session-row")
      .filter({ hasText: "prompt-ghost" });
    await expect(untitled.locator(".hws-session-project")).toHaveCount(0);
    // Under "Open now" a row doesn't say it again.
    await expect(untitled.locator(".hws-session-word")).toHaveCount(0);
    await expect(
      list.locator('section[aria-label="Open now"] .hws-session-word'),
    ).toHaveText(["Working"]);
    await expect(
      row(page, CHAT_TITLE).locator(".hws-session-project"),
    ).toHaveText("mnemos");
    await expect(
      row(page, "Check keyboard access").locator(".hws-session-word"),
    ).toHaveText("Working");
    await expect(
      row(page, FINISHED_TITLE).locator(".hws-session-word"),
    ).toHaveText("Finished");
    await expect(
      row(page, "Move the landing page").locator(".hws-session-word"),
    ).toHaveCount(0);
    await expect(row(page, "Move the landing page")).toContainText("Yesterday");
    for (const gone of [
      "progress is native-owned",
      "continue after review",
      "Open in the native app",
      "Saved session",
    ])
      await expect(list).not.toContainText(gone);
    // Groups, in order; automated runs last, closed, with their whole count.
    const headings = list.locator(".hws-session-groups h2");
    await expect(headings).toHaveText([
      /^Open now/,
      /^Earlier/,
      /^Automated runs\s*11$/,
    ]);
    const toggle = list.getByRole("button", { name: "Automated runs" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(
      list.locator('section[aria-label="Automated runs"] .hws-session-row'),
    ).toHaveCount(0);
    await expect(
      list.locator('section[aria-label="Open now"] .hws-session-row'),
    ).toHaveCount(3);
    await expect(workspace.locator(".hws-catalogue-foot")).toContainText(
      "On this Mac",
    );
    await expect(
      workspace.locator(
        '.hws-session-groups section:not([aria-label="Automated runs"]) .hws-session-row',
      ),
    ).toHaveCount(7);
    await oldWords(page, "list");
    await still(page, "12-list-automated-closed-1311.png");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(
      list.locator('section[aria-label="Automated runs"] .hws-session-row'),
    ).toHaveCount(2);
    await list
      .locator(".hws-session-groups")
      .evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await still(page, "13-list-automated-open-1311.png");
    // About this list.
    await workspace.getByRole("button", { name: "About this list" }).click();
    const about = page.locator(".hws-about-list");
    await expect(about).toHaveText(
      "This list shows your latest 50 sessions on this Mac. Polyphonic reads their names and folders, not their conversations, until you open one. Sending a message or continuing a session always takes your own click.",
    );
    await waitForAnimations(page);
    await page.waitForTimeout(250);
    await page.screenshot({ path: stillPath("14-about-this-list-1311.png") });
    await page.keyboard.press("Escape");
    await expect(about).toHaveCount(0);
    await page.setViewportSize({ width: 900, height: 995 });
    await still(page, "15-list-900.png");
    // The header says nothing while all is well, and has no usage button.
    await expect(
      workspace.locator(".hws-heading").getByTestId("place-page-state"),
    ).toHaveCount(0);
    await expect(workspace).not.toContainText("account allowance");
  });

  test("the menu: Ask Luca, and no copy of an opaque reference", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await workspace.getByRole("button", { name: "Session actions" }).click();
    const menu = workspace.locator(".hws-session-menu");
    await expect(menu.getByRole("button")).toHaveText(["Ask Luca"]);
    await expect(menu).not.toContainText("Copy session reference");
  });

  /** Types into the open session's box and sends, then waits for Delivered. */
  async function sendInto(page: Page, text: string) {
    const workspace = page.getByTestId("harness-workspace");
    const before = await workspace
      .locator('.hws-own-status[data-status="delivered"]')
      .count();
    await workspace.locator('[contenteditable="true"]').first().fill(text);
    await workspace.getByTestId("send-message").click();
    await expect(
      workspace.locator('.hws-own-status[data-status="delivered"]'),
    ).toHaveCount(before + 1);
  }

  /** A copy of the person's words arrives in the session's next read. */
  async function copyArrives(
    page: Page,
    role: "user" | "assistant",
    text: string,
  ) {
    await page.evaluate(
      ({ sessionId, role, text }) => {
        window.__BUZZ_E2E_HARNESS_DASHBOARD__?.transcripts[
          sessionId
        ]?.messages.push({ role, text });
      },
      { sessionId: CHAT_SESSION, role, text },
    );
  }

  /** The approvals waiting on the person, as the app would list them. */
  async function approvals(page: Page, conversations: string[]) {
    await page.evaluate(
      ({ conversations, luca }) => {
        const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
        if (!fixture) return;
        fixture.permissions = conversations.map((conversation, index) => ({
          pendingId: `wp74-approval-${index}`,
          request: {
            protocol: "luca.managed.permission.v1",
            resident_pubkey: luca,
            conversation_id: conversation,
            session_epoch: 1,
            turn_id: `wp74-turn-${index}`,
            acp_request_id: `wp74-acp-${index}`,
            title: "Edit settings.json",
            options: [
              { option_id: "allow", name: "Allow", kind: "allow_once" },
              { option_id: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        }));
        (
          window as unknown as {
            __BUZZ_E2E_EMIT_TAURI_EVENT__?: (
              name: string,
              payload: unknown,
            ) => void;
          }
        ).__BUZZ_E2E_EMIT_TAURI_EVENT__?.("managed-permission-pending", {});
      },
      { conversations, luca: HARNESS_FIXTURE_LUCA },
    );
  }

  /** Where the newest message ends against the top of the box. */
  async function newestAgainstBox(page: Page) {
    return page.evaluate(() => {
      const turns = document.querySelectorAll<HTMLElement>(
        ".hws-column .hws-turn",
      );
      const last = turns[turns.length - 1];
      const box = document.querySelector<HTMLElement>(
        '.hws [data-testid="message-composer"]',
      );
      if (!last || !box) throw new Error("The pane is missing a part.");
      return {
        newestBottom: Math.round(last.getBoundingClientRect().bottom),
        boxTop: Math.round(box.getBoundingClientRect().top),
      };
    });
  }

  test("A1: two identical messages, one copy arrives, one bubble goes", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    const words = "Same again.";
    await sendInto(page, words);
    await sendInto(page, words);
    const bubbles = workspace.locator(".hws-own-status");
    await expect(bubbles).toHaveCount(2);
    await copyArrives(page, "user", words);
    await expect(bubbles).toHaveCount(1, { timeout: 15_000 });
    // One copy from the session, one bubble still waiting for its own.
    await expect(
      workspace.locator(".hws-turn").filter({ hasText: words }),
    ).toHaveCount(2);
    report("two_identical_one_copy", {
      bubbles: await bubbles.count(),
      turns: await workspace
        .locator(".hws-turn")
        .filter({ hasText: words })
        .count(),
    });
    await still(page, "18-two-identical-one-copy-1311.png");
    await copyArrives(page, "user", words);
    await expect(bubbles).toHaveCount(0, { timeout: 15_000 });
    await expect(
      workspace.locator(".hws-turn").filter({ hasText: words }),
    ).toHaveCount(2);
  });

  test("A2: after a second send the bubble and its line sit clear of the box", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    await sendInto(page, "First of two.");
    await sendInto(page, "Second of two.");
    await expect(
      workspace.locator('.hws-turn[data-role="own"]').last(),
    ).toContainText("Second of two.");
    await expect
      .poll(async () => {
        const at = await newestAgainstBox(page);
        return at.newestBottom <= at.boxTop;
      })
      .toBe(true);
    report("second_send_against_box", await newestAgainstBox(page));
    await still(page, "19-after-second-send-1311.png");
    // Sending from a place higher up brings the newest into view too.
    await workspace.locator(".hws-transcript").hover();
    await page.mouse.wheel(0, -5000);
    await expect
      .poll(() =>
        workspace
          .locator(".hws-transcript")
          .evaluate((element) => element.scrollTop),
      )
      .toBe(0);
    await sendInto(page, "Third, from higher up.");
    await expect
      .poll(async () => {
        const at = await newestAgainstBox(page);
        return at.newestBottom <= at.boxTop && at.newestBottom > 0;
      })
      .toBe(true);
  });

  /** The lowest thing in the messages against the top of what the box holds. */
  async function newestAgainstDock(page: Page) {
    return page.evaluate(() => {
      const pane = document.querySelector<HTMLElement>(".hws-conversation");
      const column = pane?.querySelector<HTMLElement>(".hws-column");
      const dock = pane?.querySelector<HTMLElement>(".hws-dock-column");
      const box = pane?.querySelector<HTMLElement>(
        '[data-testid="message-composer"]',
      );
      const scroller = pane?.querySelector<HTMLElement>(".hws-transcript");
      if (!pane || !column || !dock || !box || !scroller)
        throw new Error("The pane is missing a part.");
      const newestBottom = Math.max(
        ...[...column.children].map(
          (child) => child.getBoundingClientRect().bottom,
        ),
      );
      const last = [...column.children].at(-1);
      return {
        newest: last?.textContent?.slice(0, 40) ?? "",
        newestBottom: Math.round(newestBottom),
        columnBottom: Math.round(column.getBoundingClientRect().bottom),
        dockOuterTop: Math.round(
          (dock.parentElement ?? dock).getBoundingClientRect().top,
        ),
        padding: scroller.style.paddingBottom,
        // The strip over the box (work line, notices) is hidden when it
        // holds nothing; then what sits highest is the box itself.
        dockTop: Math.round(
          dock.getBoundingClientRect().height > 0
            ? Math.min(
                dock.getBoundingClientRect().top,
                box.getBoundingClientRect().top,
              )
            : box.getBoundingClientRect().top,
        ),
        boxTop: Math.round(box.getBoundingClientRect().top),
        paneTop: Math.round(scroller.getBoundingClientRect().top),
        gapToNewest: Math.round(
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        ),
      };
    });
  }

  /** Within this of the newest line counts as reading the newest. */
  const NEAR = 32;

  test("A2: following holds through sends, copies, a long message, a list read and a resize", async ({
    page,
  }) => {
    const lines = watchConsole(page, "wp74 following");
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    const transcript = workspace.locator(".hws-transcript");
    await row(page, CHAT_TITLE).click();
    await expect(transcript).toContainText("All 412 tests pass");
    const measured: Record<string, unknown>[] = [];
    // After each step the newest sits above the box and its line, in view.
    const clear = async (step: string) => {
      await expect
        .poll(async () => {
          const at = await newestAgainstDock(page);
          return at.newestBottom <= at.dockTop && at.newestBottom > at.paneTop;
        })
        .toBe(true)
        .catch(async (error: unknown) => {
          report(`following_failed:${step}`, await newestAgainstDock(page));
          throw error;
        });
      const at = await newestAgainstDock(page);
      measured.push({ step, ...at });
      expect(at.newestBottom).toBeLessThanOrEqual(at.boxTop);
    };
    const sendHere = async (text: string) => {
      await workspace.locator('[contenteditable="true"]').first().fill(text);
      await workspace.getByTestId("send-message").click();
      await expect(
        workspace
          .locator('.hws-turn[data-role="own"]')
          .filter({ hasText: text })
          .first(),
      ).toBeAttached();
      await expect(
        workspace.locator('.hws-own-status[data-status="sending"]'),
      ).toHaveCount(0);
    };

    // Every scroll the pane makes during the ten sends, with how far it then
    // sat from the newest: nothing may move it away while it follows.
    await transcript.evaluate((element) => {
      const record: number[] = [];
      (window as unknown as { __WP74_SCROLLS__: number[] }).__WP74_SCROLLS__ =
        record;
      element.addEventListener("scroll", () => {
        record.push(
          Math.round(
            element.scrollHeight - element.scrollTop - element.clientHeight,
          ),
        );
      });
    });
    // Ten sends, the session's copies arriving between them: each copy
    // retires a bubble and shortens the page under the person.
    for (let send = 1; send <= 10; send += 1) {
      const words = `Tenfold send ${send}.`;
      await sendHere(words);
      await clear(`send_${send}`);
      if (send === 10) await still(page, "20-tenth-send-1311.png");
      await copyArrives(page, "user", words);
      await copyArrives(
        page,
        "assistant",
        `Answer ${send}: the change is in, and the note says what moved and why, in a line that wraps once on a normal window.`,
      );
    }
    await expect(workspace.locator(".hws-own-status")).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(transcript).toContainText("Answer 10:");
    await clear("all_copies_arrived");
    const scrolls = await page.evaluate(
      () =>
        (window as unknown as { __WP74_SCROLLS__: number[] }).__WP74_SCROLLS__,
    );
    report("scroll_events_during_ten_sends", {
      count: scrolls.length,
      largest_distance_px: Math.max(0, ...scrolls),
      over_32: scrolls.filter((distance) => distance > 32),
    });
    expect(Math.max(0, ...scrolls)).toBeLessThanOrEqual(32);

    // A message arrives while the person rests where this step left them.
    let arrived = 0;
    const arrives = async () => {
      arrived += 1;
      const words = `Arrived ${arrived}: a short answer while you read.`;
      await copyArrives(page, "assistant", words);
      await expect(transcript).toContainText(words, { timeout: 15_000 });
    };
    const fromNewest = () =>
      transcript.evaluate((element) =>
        Math.round(
          element.scrollHeight - element.scrollTop - element.clientHeight,
        ),
      );
    const rests: Record<string, number> = {};

    // At the newest, a wheel-up that doesn't move the pane: still following.
    await transcript
      .locator(".hws-turn")
      .last()
      .dispatchEvent("wheel", { deltaY: -120, bubbles: true });
    rests.unmoved_wheel_before = await fromNewest();
    await arrives();
    await clear("after_wheel_that_moves_nothing");
    // A mostly sideways wheel with a slight upward part: still following.
    await transcript.hover();
    await page.mouse.wheel(300, -4);
    await expect.poll(fromNewest).toBeLessThanOrEqual(NEAR);
    rests.sideways_wheel_before = await fromNewest();
    await arrives();
    await clear("after_sideways_wheel");
    // Resting 20px above the newest: the next message is followed.
    await page.mouse.wheel(0, -20);
    await expect.poll(fromNewest).toBe(20);
    rests.rest_20_before = await fromNewest();
    await arrives();
    await clear("after_rest_20");
    rests.rest_20_after = await fromNewest();
    // Resting 200px above: the next message is not followed…
    await page.mouse.wheel(0, -200);
    await expect.poll(fromNewest).toBe(200);
    const restingAt = await transcript.evaluate((element) => element.scrollTop);
    rests.rest_200_before = await fromNewest();
    await arrives();
    expect(await transcript.evaluate((element) => element.scrollTop)).toBe(
      restingAt,
    );
    rests.rest_200_after = await fromNewest();
    expect(rests.rest_200_after).toBeGreaterThan(200);
    // …and a send brings the pane to the newest.
    await sendHere("Sent from 200px up.");
    await clear("send_from_200");
    report("rests", rests);

    // A send from higher up, after the person's own wheel took them there.
    await transcript.hover();
    await page.mouse.wheel(0, -5000);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBe(0);
    await sendHere("Sent from higher up.");
    await clear("send_scrolled_up");

    // A message long enough to wrap to twelve lines.
    const long = Array.from(
      { length: 12 },
      (_, line) =>
        `Line ${line + 1} of a long note about the release window and its open questions.`,
    ).join(" ");
    await sendHere(long);
    const bubbleLines = await workspace
      .locator('.hws-turn[data-role="own"] .hws-plate')
      .last()
      .evaluate((element) => {
        const prose = element.querySelector("p") ?? element;
        return Math.round(
          prose.getBoundingClientRect().height /
            Number.parseFloat(getComputedStyle(prose).lineHeight),
        );
      });
    report("long_message_bubble_lines", bubbleLines);
    await clear("twelve_line_message");

    // A send right after the session list is read again: the read is held
    // open, seen in flight, then let finish.
    const refresh = workspace
      .getByRole("button", { name: "Refresh sessions" })
      .first();
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.listHeld = true;
    });
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.listHeld = false;
    });
    await expect(refresh).toBeEnabled({ timeout: 15_000 });
    await clear("after_list_read");
    await sendHere("Right after a list read.");
    await clear("send_after_list_read");

    // The window changes size while following.
    await page.setViewportSize({ width: 1000, height: 760 });
    await clear("resize_1000x760");
    await page.setViewportSize({ width: 1311, height: 995 });
    await clear("resize_back_1311x995");

    report("following_sequence", measured);
    // Every warning and page error is printed above; console errors fail.
    expect(lines().filter((line) => line.startsWith("error:"))).toEqual([]);
  });

  test("B: each session keeps its place while the page is open", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    const transcript = workspace.locator(".hws-transcript");
    await row(page, CHAT_TITLE).click();
    await expect(transcript).toContainText("All 412 tests pass");
    // The person scrolls up to read, by their own wheel.
    await transcript.hover();
    await page.mouse.wheel(0, -5000);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBe(0);
    await page.mouse.wheel(0, 40);
    // The place the wheel left: 40 px down from the top.
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBe(40);
    const place = 40;
    await row(page, "prompt-ghost").click();
    await expect(transcript).toContainText("The eyes follow the pointer");
    await row(page, CHAT_TITLE).click();
    await expect(transcript).toContainText("All 412 tests pass");
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBe(place);
    const kept = await transcript.evaluate((element) => ({
      scrollTop: element.scrollTop,
      gap: element.scrollHeight - element.scrollTop - element.clientHeight,
    }));
    report("place_kept", kept);
    // Left at the newest, it comes back at the newest and keeps following.
    await transcript.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await row(page, "prompt-ghost").click();
    await expect(transcript).toContainText("The eyes follow the pointer");
    await row(page, CHAT_TITLE).click();
    await expect(transcript).toContainText("All 412 tests pass");
    const atNewest = () =>
      transcript.evaluate(
        (element) =>
          element.scrollHeight - element.scrollTop - element.clientHeight < 2,
      );
    await expect.poll(atNewest).toBe(true);
    await copyArrives(page, "assistant", "A new answer, while you watch.");
    await expect(transcript).toContainText("A new answer, while you watch.", {
      timeout: 15_000,
    });
    await expect.poll(atNewest).toBe(true);
  });

  test("C: an approval for this task sits at the end of its messages, and it says Needs you", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    const lucaChat = await page.evaluate(
      () =>
        window.__BUZZ_E2E_HARNESS_DASHBOARD__?.tasks.find(
          (task) => task.state === "active",
        )?.conversationId ?? null,
    );
    expect(lucaChat).toBeTruthy();
    // One for this task's own conversation, one for Luca's own chat.
    await approvals(page, [lucaChat ?? "", "luca-own-chat"]);
    const taskRow = row(page, "Check keyboard access");
    await taskRow.click();
    const approval = workspace.locator(".hws-column .hws-approval");
    await expect(approval).toHaveCount(1);
    // The app page says its one-time answer in full, as a room's ask does.
    await expect(
      approval.locator('[data-testid="needs-you-permission-once"]'),
    ).toHaveText("Allow once");
    // In the flow of messages, last, above the box, with no caption.
    const lastInColumn = await workspace
      .locator(".hws-column > *")
      .last()
      .getAttribute("class");
    expect(lastInColumn).toContain("hws-approval");
    await expect(workspace).not.toContainText("not necessarily this session");
    await expect(workspace).not.toContainText("Requests for");
    const line = workspace.locator(".hws-work-line");
    await expect(line).toContainText("Needs your OK");
    await expect(line).not.toContainText("Working");
    await expect(line.locator(".hws-running")).toHaveCount(0);
    await expect(taskRow.locator(".hws-session-word")).toHaveText(
      "Needs your OK",
    );
    // What waits in Luca's own chat is said by the rail, on any page.
    await expect(page.getByTestId("rail-needs-you")).toBeVisible();
    report("needs_you", {
      pane_line: await line.innerText(),
      row_word: await taskRow.locator(".hws-session-word").innerText(),
      rail: await page.getByTestId("rail-needs-you").innerText(),
    });
    await still(page, "20-approval-in-the-flow-1311.png");
    // Another session's pane draws none of them.
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    await expect(workspace.locator(".hws-approval")).toHaveCount(0);
    // Answered, it goes, and the task is working again.
    await taskRow.click();
    await expect(approval).toHaveCount(1);
    await approvals(page, ["luca-own-chat"]);
    await expect(approval).toHaveCount(0);
    await expect(line.locator(".luca-followed-tag")).toHaveText("Working");
  });

  test("D1: every message sent into a listed session stays in its row", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    const rows = workspace.locator(".hws-catalogue .hws-session-row");
    const before = await rows.count();
    const foot = workspace.locator(".hws-foot-line");
    const footBefore = await foot.innerText();
    await sendInto(page, "One into this session.");
    await sendInto(page, "Two into this session.");
    await sendInto(page, "Three into this session.");
    await workspace
      .getByRole("button", { name: "Refresh sessions" })
      .first()
      .click();
    await expect(rows).toHaveCount(before);
    await expect(foot).toHaveText(footBefore);
    const list = workspace.locator(".hws-catalogue");
    for (const words of ["One into", "Two into", "Three into"])
      await expect(list).not.toContainText(words);
    report("rows_after_three_sends", { before, after: await rows.count() });
  });

  test("D2: a search opens the group its match is in", async ({ page }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    const list = workspace.locator(".hws-catalogue");
    const automated = list.locator(
      'section[aria-label="Automated runs"] .hws-session-row',
    );
    await expect(automated).toHaveCount(0);
    await workspace.getByLabel("Find a session").fill("nightly");
    await expect(automated).toHaveCount(2);
    await expect(
      list.getByRole("button", { name: "Automated runs" }),
    ).toHaveAttribute("aria-expanded", "true");
    await workspace.getByLabel("Find a session").fill("");
    await expect(automated).toHaveCount(0);
  });

  test("E: a failed read says one plain line, keeps the box, and claims nothing", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    await sendInto(page, "Is it up yet?");
    await expect(
      workspace.locator('.hws-turn[data-role="own"] .hws-own-status').last(),
    ).toHaveText("Delivered");
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture)
        fixture.transcriptError = "Native transcript read was interrupted.";
    });
    const failure = workspace.locator(".hws-inline-error");
    await expect(failure).toBeVisible({ timeout: 15_000 });
    await expect(failure).toHaveText("Couldn’t read this session.Try again");
    // Said where the newest would be, so it is in view at the foot.
    await expect(failure).toBeInViewport();
    await expect(workspace).not.toContainText("Native transcript");
    await expect(workspace).not.toContainText("Refresh sessions");
    await expect(workspace).not.toContainText("Working in");
    // The box is the session's own: usable, with its words.
    await expect(
      workspace.locator(".hws-composer [data-placeholder]").first(),
    ).toHaveAttribute("data-placeholder", "Message Claude Code…");
    await expect(
      workspace.locator('.hws-composer [contenteditable="true"]'),
    ).toHaveCount(1);
    await still(page, "21-read-failed-1311.png");
    expect(await oldWords(page, "read-failed")).toEqual([]);
    // Try again reads this session again.
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) delete fixture.transcriptError;
    });
    await failure.getByRole("button", { name: "Try again" }).click();
    await expect(failure).toHaveCount(0);
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
  });

  test("F: typing goes in while the list is read; only Send waits", async ({
    page,
  }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    await expect(workspace.locator(".hws-transcript")).toContainText(
      "All 412 tests pass",
    );
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.listHeld = true;
    });
    await workspace
      .getByRole("button", { name: "Refresh sessions" })
      .first()
      .click();
    const editor = workspace
      .locator('.hws-composer [contenteditable="true"]')
      .first();
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type("During the refresh.");
    await expect(editor).toHaveText("During the refresh.");
    const send = workspace.getByTestId("send-message");
    await expect(send).toBeDisabled();
    report("typing_during_refresh", {
      editable: true,
      send_disabled: await send.isDisabled(),
    });
    await page.evaluate(() => {
      const fixture = window.__BUZZ_E2E_HARNESS_DASHBOARD__;
      if (fixture) fixture.listHeld = false;
    });
    await expect(send).toBeEnabled({ timeout: 15_000 });
    await expect(editor).toHaveText("During the refresh.");
  });

  test("H: the menu opened from the keyboard takes focus", async ({ page }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, CHAT_TITLE).click();
    const actions = workspace.getByRole("button", { name: "Session actions" });
    await actions.focus();
    await page.keyboard.press("Enter");
    await expect(
      workspace.locator(".hws-session-menu").getByRole("button", {
        name: "Ask Luca",
      }),
    ).toBeFocused();
  });

  test("G: the Continue card", async ({ page }) => {
    await boot(page, chatState);
    const workspace = await openClaudePage(page);
    await row(page, "Move the landing page").click();
    await workspace
      .getByRole("button", { name: "Continue session", exact: true })
      .click();
    const card = page.getByTestId("runtime-task-confirmation");
    await expect(card).toBeVisible();
    report("continue_card", await card.innerText());
    for (const word of [
      "native",
      "exact session",
      "Runtime",
      "metadata",
      "policy",
    ])
      await expect(card).not.toContainText(word);
    // The person asked, here: no resident is named as asking. The title is
    // said once, and what can't change is said, not drawn as a control.
    await expect(card).not.toContainText("Requested with");
    await expect(card).not.toContainText("Continue Move");
    await expect(card.getByRole("combobox")).toHaveCount(0);
    await still(page, "22-continue-card-1311.png");
  });

  test.describe("up close", () => {
    test.use({ deviceScaleFactor: 3 });

    test("the box region at 3x", async ({ page }) => {
      await boot(page, chatState);
      const workspace = await openClaudePage(page);
      await row(page, CHAT_TITLE).click();
      await expect(workspace.locator(".hws-transcript")).toContainText(
        "All 412 tests pass",
      );
      await settle(page);
      const dock = await workspace.locator(".hws-dock").boundingBox();
      expect(dock).not.toBeNull();
      if (!dock) return;
      await page.screenshot({
        path: stillPath("01b-open-session-box-crop-3x.png"),
        clip: {
          x: dock.x,
          y: dock.y - 120,
          width: dock.width,
          height: dock.height + 120,
        },
        scale: "device",
      });
    });
  });
});
