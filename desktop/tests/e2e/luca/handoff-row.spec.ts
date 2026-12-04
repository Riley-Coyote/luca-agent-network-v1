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
