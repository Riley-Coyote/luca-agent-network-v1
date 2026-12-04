import { mkdirSync, writeFileSync } from "node:fs";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge, TEST_IDENTITIES } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-76 · a hand-off shows in the conversation.
 *
 * When Luca hands a message to another app's open session, the resident's
 * chat shows it as one row in "Current work": the app's mark, the app (and
 * the session's name when one is known), and one word at the right. The mock
 * bridge stands in for the native host: approving a send saves the task as
 * sending and announces it, and the spec moves it on as the host reports.
 */

const DM_ID = "f48efb06-0c93-5025-aac9-2e646bb6bfa8";
const LUCA = TEST_IDENTITIES.alice.pubkey;
const TARGET_FOLDER = "/synthetic/projects/release";
const MADE_UP_LABEL = "Claude Code session 95695a4c";
const STILLS =
  process.env.WP76_STILLS ??
  "/private/tmp/claude-501/s/366937360359/scratchpad/map-dec4/wp76/stills";
const RESULTS =
  process.env.WP76_RESULTS ??
  "/private/tmp/claude-501/s/366937360359/scratchpad/map-dec4/wp76/results";

const WIDE = { width: 1311, height: 995 };
const NARROW = { width: 900, height: 995 };

type Seeds = Parameters<typeof installMockBridge>[1];
type TaskSeed = NonNullable<NonNullable<Seeds>["runtimeTasks"]>[number];

const errorsByPage = new WeakMap<Page, string[]>();

test.beforeAll(() => {
  mkdirSync(STILLS, { recursive: true });
  mkdirSync(RESULTS, { recursive: true });
});

test.afterEach(async ({ page }, testInfo) => {
  const errors = errorsByPage.get(page) ?? [];
  writeFileSync(
    `${RESULTS}/console-${testInfo.title.replace(/[^a-z0-9]+/gi, "-")}.json`,
    JSON.stringify(errors, null, 2),
  );
  expect(errors).toEqual([]);
});

function record(name: string, value: unknown) {
  writeFileSync(`${RESULTS}/${name}.json`, JSON.stringify(value, null, 2));
}

function handoffTask(overrides: Partial<TaskSeed> & { taskId: string }) {
  const now = new Date(Date.now() + 60_000).toISOString();
  return {
    conversationId: DM_ID,
    residentPubkey: LUCA,
    runtimeFamily: "claude_code" as const,
    summary: "Pass the release note to the open session",
    state: "queued" as const,
    startedAt: now,
    updatedAt: now,
    workingFolder: TARGET_FOLDER,
    operation: "send_message" as const,
    controlOwner: "native_app" as const,
    targetLabel: MADE_UP_LABEL,
    ...overrides,
  };
}

async function open(page: Page, seeds: Seeds = {}) {
  const errors: string[] = [];
  errorsByPage.set(page, errors);
  page.on("pageerror", (error) => errors.push(`pageerror ${error.message}`));
  page.on("console", (message) => {
    if (message.text().includes("GL Driver Message")) return;
    if (message.type() === "error" || message.type() === "warning")
      errors.push(`${message.type()} ${message.text().slice(0, 300)}`);
  });
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, value),
    {
      key: FEATURE_OVERRIDES_STORAGE_KEY,
      value: JSON.stringify({ "shell-frame": true }),
    },
  );
  await installMockBridge(page, {
    managedAgents: [
      {
        pubkey: LUCA,
        name: "Luca",
        status: "running",
        channelNames: ["general", "alice-tyler"],
      },
    ],
    searchProfiles: [{ pubkey: LUCA, displayName: "Luca", isAgent: true }],
    ...seeds,
  });
  await page.goto(`/#/channels/${DM_ID}`);
  await expect(page.getByTestId("message-input")).toBeVisible({
    timeout: 30_000,
  });
}

function row(page: Page, taskId: string): Locator {
  return page.getByTestId(`handoff-row-${taskId}`);
}

async function update(page: Page, taskId: string, patch: Partial<TaskSeed>) {
  await page.evaluate(
    ({ taskId, patch }) =>
      window.__BUZZ_E2E_UPDATE_RUNTIME_TASK__?.(taskId, patch),
    { taskId, patch },
  );
}

async function still(page: Page, name: string, size = WIDE) {
  await page.setViewportSize(size);
  await waitForAnimations(page);
  await page.screenshot({ path: `${STILLS}/${name}.png` });
}

/** How many visible pieces of text on the whole screen carry `text`. */
async function timesShown(page: Page, text: string) {
  return page.evaluate((needle) => {
    let shown = 0;
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
    );
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent?.includes(needle)) continue;
      const element = node.parentElement;
      if (!element) continue;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (
        box.width > 1 &&
        box.height > 1 &&
        style.visibility !== "hidden" &&
        Number(style.opacity) > 0
      )
        shown += 1;
    }
    return shown;
  }, text);
}

async function sendOwnerMessage(page: Page, content: string) {
  await page.getByTestId("message-input").fill(content);
  await page.getByTestId("send-message").click();
  const owner = page
    .getByTestId("message-row")
    .filter({ hasText: content })
    .last();
  await expect(owner).toBeVisible();
  return owner;
}

test("an approved send shows Sending… at once, then Delivered, and leaves on the next message", async ({
  page,
}) => {
  await open(page, {
    runtimeTaskProposals: [
      {
        proposalId: "wp76-send",
        conversationId: DM_ID,
        residentPubkey: LUCA,
        runtimeFamily: "claude_code",
        summary: "Pass the release note to the open session",
        createdAt: new Date().toISOString(),
        operation: "send_message",
        sourceId: "synthetic-source",
        sessionId: "synthetic-session-ref",
        targetLabel: MADE_UP_LABEL,
        targetWorkingFolder: TARGET_FOLDER,
        handoffTaskId: "handoff-a",
      },
    ],
  });
  const run = page.getByTestId("needs-you-proposal-run");
  await expect(run).toBeEnabled();
  await page.evaluate(() => {
    const marks: { click?: number; row?: number } = {};
    (window as unknown as { __WP76__: typeof marks }).__WP76__ = marks;
    document.addEventListener(
      "click",
      (event) => {
        if (
          (event.target as Element | null)?.closest(
            '[data-testid="needs-you-proposal-run"]',
          )
        )
          marks.click = performance.now();
      },
      true,
    );
    new MutationObserver(() => {
      const found = document.querySelector(
        '[data-testid="handoff-row-handoff-a"]',
      );
      if (marks.row === undefined && found?.textContent?.includes("Sending…"))
        marks.row = performance.now();
    }).observe(document.body, { childList: true, subtree: true });
  });
  await run.click();
  const handoff = row(page, "handoff-a");
  await expect(handoff).toContainText("Sending…");
  const marks = await page.evaluate(
    () =>
      (window as unknown as { __WP76__: { click: number; row: number } })
        .__WP76__,
  );
  record("row-shown-ms-after-approval", marks.row - marks.click);
  await expect(handoff).toContainText("Claude Code");
  await expect(handoff).not.toContainText("session 95695a4c");
  expect(await timesShown(page, "session 95695a4c")).toBe(0);
  await expect(
    page.locator('.luca-room-stack__head[data-kind="work"]'),
  ).toBeVisible();
  // A row still sending cannot be closed: nothing about it has settled.
  await expect(handoff.getByRole("button")).toHaveCount(0);
  await still(page, "01-sending");
  const sending = await timesShown(page, "Sending…");

  await update(page, "handoff-a", { state: "awaiting_native" });
  await expect(handoff).toContainText("Delivered");
  await expect(page.getByTestId("runtime-task-notice")).toHaveCount(0);
  // Claude Code sessions cannot be opened from here: no dead Open.
  await expect(handoff.getByRole("button", { name: /Open/ })).toHaveCount(0);
  await still(page, "02-delivered");
  const delivered = await timesShown(page, "Delivered");
  await still(page, "02-delivered-900", NARROW);
  const deliveredNarrow = await timesShown(page, "Delivered");
  await page.setViewportSize(WIDE);
  expect(await timesShown(page, "session 95695a4c")).toBe(0);
  const announced = await page
    .locator('[aria-live="polite"]')
    .allTextContents();
  record("announcements-after-delivered", announced);

  await sendOwnerMessage(page, "Thanks, carry on.");
  await expect(handoff).toHaveCount(0);
  await still(page, "03-left-on-next-message");
  record("places-sending-delivered", {
    sending,
    delivered,
    deliveredNarrow,
    afterNextMessage: await timesShown(page, "Delivered"),
  });
  expect(sending).toBe(1);
  expect(delivered).toBe(1);
  expect(deliveredNarrow).toBe(1);
});

test("Not confirmed and Not delivered stay past the next message until dismissed, and stay dismissed", async ({
  page,
}) => {
  await open(page, {
    runtimeTasks: [
      handoffTask({
        taskId: "handoff-unconfirmed",
        state: "interrupted",
        error:
          "Delivery could not be confirmed. Review the selected session in Claude Code; Polyphonic will not resend automatically.",
      }),
    ],
  });
  const unconfirmed = row(page, "handoff-unconfirmed");
  await expect(unconfirmed).toContainText("Not confirmed");
  await expect(unconfirmed).toContainText("Claude Code");
  await expect(unconfirmed.getByRole("button", { name: "Retry" })).toHaveCount(
    0,
  );
  await expect(page.getByTestId("runtime-task-notice")).toHaveCount(0);
  await still(page, "04-not-confirmed");
  const places = await timesShown(page, "Not confirmed");
  await sendOwnerMessage(page, "Did it arrive?");
  await expect(unconfirmed).toContainText("Not confirmed");
  await unconfirmed
    .getByRole("button", { name: "Dismiss Claude Code" })
    .click();
  await expect(unconfirmed).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("message-input")).toBeVisible();
  await expect(page.locator('[data-testid^="handoff-row-"]')).toHaveCount(0);
  expect(places).toBe(1);
  record("places-not-confirmed", places);
});

test("a delivered row stays when the next message fails to send, and leaves when it is sent", async ({
  page,
}) => {
  await open(page, {
    sendChannelMessageErrors: ["relay rejected event: temporary failure"],
    runtimeTasks: [
      handoffTask({
        taskId: "handoff-kept",
        // Saved before the host's report, so the report is the newer one.
        startedAt: new Date(Date.now() - 5_000).toISOString(),
        updatedAt: new Date(Date.now() - 5_000).toISOString(),
      }),
    ],
  });
  const handoff = row(page, "handoff-kept");
  await expect(handoff).toContainText("Sending…");
  // The host reports delivery now, so a message after it is later.
  await update(page, "handoff-kept", { state: "awaiting_native" });
  await expect(handoff).toContainText("Delivered");
  await page.getByTestId("message-input").fill("Is it there yet?");
  await page.keyboard.press("Enter");
  const failed = page.getByTestId("message-send-failed");
  await expect(failed).toHaveText(/Not sent.*Retry/);
  // Give the row every chance to leave; a message that was not sent keeps it.
  await page.waitForTimeout(750);
  await expect(handoff).toContainText("Delivered");
  await still(page, "09-delivered-kept-after-failed-send");
  await failed.getByRole("button", { name: "Retry sending message" }).click();
  await expect(failed).toHaveCount(0);
  await expect(handoff).toHaveCount(0);
});

test("a dismissal covers the hand-off only in the state it was in", async ({
  page,
}) => {
  await open(page, {
    runtimeTasks: [
      handoffTask({ taskId: "handoff-once", state: "awaiting_native" }),
    ],
  });
  const handoff = row(page, "handoff-once");
  await expect(handoff).toContainText("Delivered");
  await handoff.getByRole("button", { name: "Dismiss Claude Code" }).click();
  await expect(handoff).toHaveCount(0);
  // A dismissed Delivered row stays gone after a reload.
  await page.reload();
  await expect(page.getByTestId("message-input")).toBeVisible();
  await page.waitForTimeout(750);
  await expect(handoff).toHaveCount(0);
  // A later change to a state that wants a glance brings it back, once.
  await update(page, "handoff-once", {
    state: "interrupted",
    error: "Delivery could not be confirmed.",
    updatedAt: new Date(Date.now() + 120_000).toISOString(),
  });
  await expect(handoff).toContainText("Not confirmed");
  await still(page, "10-returned-after-dismissal");
  await handoff.getByRole("button", { name: "Dismiss Claude Code" }).click();
  await expect(handoff).toHaveCount(0);
  await update(page, "handoff-once", {
    state: "interrupted",
    error: "Delivery could not be confirmed.",
    updatedAt: new Date(Date.now() + 180_000).toISOString(),
  });
  await page.waitForTimeout(750);
  await expect(handoff).toHaveCount(0);
  // A different failure than the one dismissed shows again.
  await update(page, "handoff-once", {
    state: "interrupted",
    error: "The session closed before it answered.",
    updatedAt: new Date(Date.now() + 240_000).toISOString(),
  });
  await expect(handoff).toContainText("Not confirmed");
});

test("hand-offs there when the chat opens are never read out; a change while it is open is", async ({
  page,
}) => {
  const before = new Date(Date.now() - 30_000).toISOString();
  await open(page, {
    runtimeTasks: [
      handoffTask({
        taskId: "present-one",
        targetLabel: "Fix the composer",
        startedAt: before,
        updatedAt: before,
      }),
      handoffTask({
        taskId: "present-two",
        targetLabel: "Release notes",
        startedAt: before,
        updatedAt: before,
      }),
      handoffTask({
        taskId: "present-three",
        runtimeFamily: "codex",
        targetLabel: "Weekly report",
        startedAt: before,
        updatedAt: before,
      }),
    ],
  });
  const announcer = page.getByTestId("handoff-announcer");
  await expect(page.locator('[data-testid^="handoff-row-"]')).toHaveCount(3);
  await page.waitForTimeout(1_000);
  const onOpening = await announcer.textContent();
  await update(page, "present-two", { state: "awaiting_native" });
  await expect(row(page, "present-two")).toContainText("Delivered");
  await expect(announcer).toHaveText("Claude Code · Release notes: Delivered");
  record("announcements-three-present", {
    onOpening,
    afterOneChanged: await announcer.textContent(),
  });
  expect(onOpening).toBe("");
});

test("every row's buttons have a name no other row shares", async ({
  page,
}) => {
  await open(page, {
    runtimeTasks: [
      handoffTask({
        taskId: "unnamed-one",
        state: "awaiting_native",
        startedAt: new Date(Date.now() + 10_000).toISOString(),
      }),
      handoffTask({
        taskId: "unnamed-two",
        state: "awaiting_native",
        startedAt: new Date(Date.now() + 20_000).toISOString(),
      }),
      handoffTask({
        taskId: "unnamed-three",
        state: "interrupted",
        startedAt: new Date(Date.now() + 30_000).toISOString(),
      }),
      handoffTask({
        taskId: "named-codex",
        runtimeFamily: "codex",
        state: "awaiting_native",
        targetLabel: "Weekly report",
        providerSessionId: "4b1c0f9e-1111-4222-8333-944445555666",
        startedAt: new Date(Date.now() + 40_000).toISOString(),
      }),
    ],
  });
  const rows = page.locator('[data-testid^="handoff-row-"]');
  await expect(rows).toHaveCount(4);
  const names = await rows
    .getByRole("button")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? ""),
    );
  record("button-names", names);
  expect(new Set(names).size).toBe(names.length);
  expect(names).toEqual([
    "Dismiss Claude Code, Delivered, 1",
    "Dismiss Claude Code, Delivered, 2",
    "Dismiss Claude Code, Not confirmed",
    "Open in Codex, Codex · Weekly report",
    "Dismiss Codex · Weekly report",
  ]);
});

test("Not delivered has no Retry while the app says it cannot retry", async ({
  page,
}) => {
  await open(page, {
    runtimeTasks: [
      handoffTask({
        taskId: "handoff-refused",
        runtimeFamily: "codex",
        targetLabel: "Codex session 0a1b2c3d",
        providerSessionId: "4b1c0f9e-1111-4222-8333-944445555666",
        state: "failed",
        error: "The session refused the message.",
      }),
    ],
  });
  const refused = row(page, "handoff-refused");
  await expect(refused).toContainText("Codex");
  await expect(refused).toContainText("Not delivered");
  await expect(refused).not.toContainText("0a1b2c3d");
  await expect(refused.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(
    refused.getByRole("button", { name: "Open in Codex" }),
  ).toBeVisible();
  await expect(page.getByTestId("runtime-task-notice")).toHaveCount(0);
  await still(page, "05-not-delivered");
  const places = await timesShown(page, "Not delivered");
  await refused.getByRole("button", { name: "Open in Codex" }).click();
  expect(
    await page.evaluate(() => window.__BUZZ_E2E_OPENED_RUNTIME_TASKS__),
  ).toEqual(["handoff-refused"]);
  expect(places).toBe(1);
  record("places-not-delivered", places);
});

test("a Polyphonic-run task keeps its row beside a hand-off", async ({
  page,
}) => {
  const start = new Date(Date.now() + 60_000).toISOString();
  await open(page, {
    runtimeTasks: [
      {
        taskId: "own-run",
        conversationId: DM_ID,
        residentPubkey: LUCA,
        runtimeFamily: "claude_code",
        summary: "Tidy the changelog",
        state: "active",
        startedAt: start,
      },
      handoffTask({ taskId: "handoff-beside", state: "awaiting_native" }),
    ],
  });
  const own = page.locator(".luca-runtime-task-item");
  await expect(own).toContainText("Tidy the changelog");
  await expect(own).toContainText("Working");
  await expect(own.getByRole("button", { name: "Stop" })).toBeVisible();
  const handoff = row(page, "handoff-beside");
  await expect(handoff).toContainText("Delivered");
  await expect(own).not.toContainText("Delivered");
  await expect(handoff).not.toContainText("Tidy the changelog");
  await still(page, "06-own-task-beside-handoff");
  const places = await timesShown(page, "Delivered");
  await still(page, "06-own-task-beside-handoff-900", NARROW);
  const placesNarrow = await timesShown(page, "Delivered");
  const ownBox = await own.boundingBox();
  const handoffBox = await handoff.boundingBox();
  record("own-task-beside-handoff", {
    places,
    placesNarrow,
    ownBox,
    handoffBox,
  });
  expect(places).toBe(1);
  expect(placesNarrow).toBe(1);
  expect(ownBox && handoffBox && handoffBox.y >= ownBox.y + ownBox.height).toBe(
    true,
  );
});

test("two hand-offs at once are two rows, oldest first", async ({ page }) => {
  await open(page, {
    runtimeTasks: [
      handoffTask({
        taskId: "handoff-first",
        startedAt: new Date(Date.now() + 30_000).toISOString(),
      }),
      handoffTask({
        taskId: "handoff-second",
        runtimeFamily: "codex",
        targetLabel: "Weekly report",
        providerSessionId: "4b1c0f9e-1111-4222-8333-944445555666",
      }),
    ],
  });
  const first = row(page, "handoff-first");
  const second = row(page, "handoff-second");
  await expect(first).toContainText("Sending…");
  await expect(second).toContainText("Codex · Weekly report");
  // The seeds were saved a minute ahead; the host's report comes after them.
  await update(page, "handoff-second", {
    state: "awaiting_native",
    updatedAt: new Date(Date.now() + 120_000).toISOString(),
  });
  await expect(second).toContainText("Delivered");
  await expect(first).toContainText("Sending…");
  const firstBox = await first.boundingBox();
  const secondBox = await second.boundingBox();
  expect(firstBox && secondBox && secondBox.y > firstBox.y).toBe(true);
  await still(page, "07-two-handoffs");
  record("two-handoffs", {
    sending: await timesShown(page, "Sending…"),
    delivered: await timesShown(page, "Delivered"),
  });
});

test("the panel's room is measured again when the window resizes or the message box moves", async ({
  page,
}) => {
  const fourRows = [
    handoffTask({
      taskId: "room-1",
      state: "awaiting_native",
      targetLabel: "Fix the composer",
      startedAt: new Date(Date.now() + 10_000).toISOString(),
    }),
    handoffTask({
      taskId: "room-2",
      state: "interrupted",
      targetLabel: "Release notes",
      startedAt: new Date(Date.now() + 20_000).toISOString(),
    }),
    handoffTask({
      taskId: "room-3",
      runtimeFamily: "codex",
      targetLabel: "Weekly report",
      startedAt: new Date(Date.now() + 30_000).toISOString(),
    }),
    handoffTask({
      taskId: "room-4",
      runtimeFamily: "codex",
      state: "awaiting_native",
      targetLabel: "Codex session 0a1b2c3d",
      startedAt: new Date(Date.now() + 40_000).toISOString(),
    }),
  ];
  await open(page, { runtimeTasks: fourRows });
  const rows = page.locator('[data-testid^="handoff-row-"]');
  await expect(rows).toHaveCount(4);
  const room = () =>
    page.evaluate(() => {
      const stack = document.querySelector<HTMLElement>(".luca-room-stack");
      const body = document.querySelector<HTMLElement>(
        ".luca-room-stack__body",
      );
      const composer = document.querySelector(
        '[data-testid="message-composer"]',
      );
      if (!stack || !body || !composer) throw new Error("No panel.");
      const composerTop = composer.getBoundingClientRect().top;
      return {
        rest: stack.style.getPropertyValue("--luca-room-stack-rest"),
        whole: stack.style.getPropertyValue("--luca-room-stack-whole"),
        stackBottom: Math.round(stack.getBoundingClientRect().bottom),
        composerTop: Math.round(composerTop),
        scrolls: body.scrollHeight > body.clientHeight + 1,
        // Every row's bottom, against the top of the message box.
        rowsClear: [
          ...document.querySelectorAll('[data-testid^="handoff-row-"]'),
        ].every((row) => row.getBoundingClientRect().bottom <= composerTop + 1),
      };
    });
  const settle = async () => {
    await waitForAnimations(page);
    await page.waitForTimeout(400);
  };
  // The empty chat holds the message box in its middle once it knows it is
  // empty; the panel is measured again when the box moves there.
  await expect(
    page.locator("[data-first-message-column][data-first-message]"),
  ).toHaveCount(1);
  await settle();
  const opened = await room();
  await still(page, "11-room-before-resize-1311");
  await page.setViewportSize(NARROW);
  await settle();
  const narrow = await room();
  await page.setViewportSize(WIDE);
  await settle();
  const resized = await room();
  await still(page, "11-room-after-resize-1311");
  // The last row can always be reached: the panel scrolls, under a fade.
  await page.locator(".luca-room-stack__body").evaluate((body) => {
    body.scrollTop = body.scrollHeight;
  });
  const last = await rows.last().boundingBox();
  record("room-on-resize", { opened, narrow, resized, last });
  for (const each of [opened, narrow, resized]) {
    // An empty chat has no conversation to keep in view: the panel may use
    // all the room above the message box, so all four rows show.
    expect(each.rest).toBe(each.whole);
    expect(each.stackBottom).toBeLessThanOrEqual(each.composerTop + 1);
    expect(each.scrolls).toBe(false);
    expect(each.rowsClear).toBe(true);
  }
  expect(resized).toEqual(opened);
  expect(last && last.y + last.height).toBeLessThanOrEqual(
    resized.composerTop + 1,
  );
});

test("the row matches its neighbours' type, spacing and left edge", async ({
  page,
}) => {
  await open(page, {
    runtimeTasks: [
      handoffTask({ taskId: "handoff-neighbour", state: "interrupted" }),
    ],
  });
  const handoff = row(page, "handoff-neighbour");
  await expect(handoff).toContainText("Not confirmed");
  const owner = await sendOwnerMessage(page, "Check the release notes.");
  const receiptId = await owner.getAttribute("data-message-id");
  if (!receiptId) throw new Error("Expected an owner event ID.");
  let sequence = 0;
  for (const [kind, extra] of [
    ["turn_started", {}],
    ["failed", { failure: "runtime" }],
  ] as const) {
    sequence += 1;
    await page.evaluate(
      ({ frame }) =>
        window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
          "luca://managed-presentation",
          frame,
        ),
      {
        frame: {
          protocol: "luca.managed.presentation.v1",
          kind,
          resident_pubkey: LUCA,
          conversation_id: DM_ID,
          turn_id: "wp76-turn",
          dispatch_receipt_id: receiptId,
          session_epoch: 7,
          sequence,
          ...extra,
        },
      },
    );
  }
  const resident = page.getByTestId(`resident-activity-${LUCA}`);
  await expect(resident).toHaveAttribute(
    "data-activity-state",
    "needs-attention",
  );
  await expect(handoff).toContainText("Not confirmed");
  await still(page, "08-beside-a-resident-row");
  const measure = (locator: Locator) =>
    locator.evaluate((element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return {
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        lineHeight: style.lineHeight,
        letterSpacing: style.letterSpacing,
        color: style.color,
        left: Math.round(box.left * 100) / 100,
      };
    });
  const box = (locator: Locator) =>
    locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        left: rect.left,
        right: rect.right,
        height: rect.height,
        paddingLeft: style.paddingLeft,
        gap: style.gap,
      };
    });
  const result = {
    handoffText: await measure(
      handoff.locator(".luca-activity-item__label").first(),
    ),
    handoffWord: await measure(handoff.locator(".luca-handoff-item__word")),
    residentText: await measure(
      resident.locator(".luca-activity-item__label").first(),
    ),
    handoffItem: await box(handoff),
    residentItem: await box(resident),
    handoffAction: await measure(
      handoff.getByRole("button", { name: "Dismiss Claude Code" }),
    ),
    residentAction: await measure(
      resident.locator(".luca-activity-item__action").first(),
    ),
  };
  record("row-matches-neighbours", result);
  expect(result.handoffText.fontSize).toBe(result.residentText.fontSize);
  expect(result.handoffText.lineHeight).toBe(result.residentText.lineHeight);
  expect(result.handoffText.fontFamily).toBe(result.residentText.fontFamily);
  expect(result.handoffText.left).toBe(result.residentText.left);
  expect(result.handoffWord.fontSize).toBe(result.residentText.fontSize);
  expect(result.handoffItem.left).toBe(result.residentItem.left);
  expect(result.handoffItem.height).toBe(result.residentItem.height);
  expect(result.handoffAction.fontSize).toBe(result.residentAction.fontSize);
  // The word and the row's controls stay inside the row.
  expect(result.handoffWord.left).toBeGreaterThan(result.handoffText.left);
  expect(result.handoffAction.left).toBeLessThan(result.handoffItem.right);
});
