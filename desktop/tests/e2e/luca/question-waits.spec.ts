import { mkdirSync } from "node:fs";

import { expect, type Page, test } from "@playwright/test";

import type { ActivityTrace } from "../../../src/features/messages/activity/activityTraceTypes";
import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-82: a question waits for you, and tells you. Through the test bridge
 * only: the host's lists and events are mocked, everything the page does
 * with them runs as shipped. Made-up residents and words throughout.
 */

// The empty-room film runs on a software GPU here; still motion keeps every
// click on time and is what a reduced-motion owner sees anyway.
test.use({ contextOptions: { reducedMotion: "reduce" } });

const LUCA = "a".repeat(64);
const GENERAL = "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50";
const SECRET = "Should the garden gate stay unlocked on Sundays?";
const MINUTE = 60_000;
const STILLS = process.env.WP82_STILLS;
// Stills are taken at 1311×995, then 900 wide (WP82_WIDTH=900).
const WIDTH = Number(process.env.WP82_WIDTH ?? 0);
if (WIDTH > 0) test.use({ viewport: { height: 995, width: WIDTH } });

type Seed = {
  pendingId: string;
  channelName?: string;
  askedAtMs?: number;
  request: {
    conversation_id?: string;
    resident_pubkey: string;
    message: string;
    fields: Array<{
      key: string;
      label: string;
      description: string | null;
      kind: "text";
      options: [];
      required: boolean;
    }>;
  };
};

/** What the test bridge adds to the page, read through a cast. */
type Bridge = Window & {
  __BUZZ_E2E_PUSH_MANAGED_INPUT__?: (seed: Seed) => void;
  __BUZZ_E2E_WITHDRAW_MANAGED_INPUT__?: (pendingId: string) => void;
  __BUZZ_E2E_CLICK_NOTIFICATION__?: (index: number) => boolean;
  __BUZZ_E2E_NOTIFICATIONS__?: Array<{ body: string | null; title: string }>;
  __BUZZ_E2E_COMMANDS__?: string[];
};

function question(
  pendingId: string,
  where: { channelName?: string; conversationId?: string },
  askedAtMs = Date.now(),
): Seed {
  return {
    askedAtMs,
    channelName: where.channelName,
    pendingId,
    request: {
      conversation_id: where.conversationId,
      fields: [
        {
          description: null,
          key: "answer",
          kind: "text",
          label: "Your answer",
          options: [],
          required: true,
        },
      ],
      message: SECRET,
      resident_pubkey: LUCA,
    },
  };
}

async function boot(
  page: Page,
  {
    hash = `/channels/${GENERAL}`,
    managedInputs = [],
    managedPermissions = [],
  }: {
    hash?: string;
    managedInputs?: Seed[];
    managedPermissions?: unknown[];
  } = {},
) {
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ "shell-frame": true }));
  }, FEATURE_OVERRIDES_STORAGE_KEY);
  await installMockBridge(page, {
    managedAgents: [
      {
        channelNames: ["general", "random"],
        name: "Luca",
        pubkey: LUCA,
        status: "running",
      },
    ],
    managedInputs,
    managedPermissions,
    searchProfiles: [{ displayName: "Luca", isAgent: true, pubkey: LUCA }],
  } as unknown as Parameters<typeof installMockBridge>[1]);
  await page.goto(`/?e2e=mock#${hash}`);
  // Both lists answered once: only cards raised after this are new.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const commands = (window as Bridge).__BUZZ_E2E_COMMANDS__ ?? [];
        return (
          commands.includes("list_pending_managed_inputs") &&
          commands.includes("list_pending_managed_permissions")
        );
      }),
    )
    .toBe(true);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

function notifications(page: Page) {
  return page.evaluate(
    () => (window as Bridge).__BUZZ_E2E_NOTIFICATIONS__ ?? [],
  );
}

async function still(page: Page, name: string) {
  if (!STILLS) return;
  mkdirSync(STILLS, { recursive: true });
  await waitForAnimations(page);
  const width = page.viewportSize()?.width ?? 0;
  await page.screenshot({ path: `${STILLS}/${name}-${width}.png` });
}

test("a question raised elsewhere tells you once, and only who and where", async ({
  page,
}) => {
  await boot(page);
  // The owner is looking at #general; the question waits in #random.
  await page.evaluate(
    (seed) => (window as Bridge).__BUZZ_E2E_PUSH_MANAGED_INPUT__?.(seed),
    question("question-elsewhere", { channelName: "random" }),
  );
  await expect.poll(async () => (await notifications(page)).length).toBe(1);
  const [shown] = await notifications(page);
  expect(shown.title).toBe("Luca has a question");
  expect(shown.body ?? "").toMatch(/^Waiting for your answer in \S/);
  expect(JSON.stringify(shown)).not.toContain("garden");

  // The same card heard again is still one notification.
  await page.evaluate(
    (seed) => (window as Bridge).__BUZZ_E2E_PUSH_MANAGED_INPUT__?.(seed),
    question("question-elsewhere", { channelName: "random" }),
  );
  await page.waitForTimeout(500);
  expect(await notifications(page)).toHaveLength(1);

  // Its click lands on that conversation with the card in view and focused.
  expect(
    await page.evaluate(
      () => (window as Bridge).__BUZZ_E2E_CLICK_NOTIFICATION__?.(0) ?? false,
    ),
  ).toBe(true);
  const card = page.locator('[data-pending-id="question-elsewhere"]');
  await expect(card).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
            "[data-pending-id]",
          )?.dataset.pendingId ?? null,
      ),
    )
    .toBe("question-elsewhere");
  await expect(card).toBeInViewport();
});

test("a question raised where you are looking never notifies", async ({
  page,
}) => {
  await boot(page);
  await page.bringToFront();
  const focused = await page.evaluate(() => document.hasFocus());
  test.skip(!focused, "this browser never gives the page focus");
  await page.evaluate(
    (seed) => (window as Bridge).__BUZZ_E2E_PUSH_MANAGED_INPUT__?.(seed),
    question("question-here", { conversationId: GENERAL }),
  );
  await expect(page.locator('[data-pending-id="question-here"]')).toHaveCount(
    1,
  );
  await page.waitForTimeout(500);
  expect(await notifications(page)).toHaveLength(0);
});

test("a card whose asking side let go comes down, and the next one shows at once", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(
    (seed) => (window as Bridge).__BUZZ_E2E_PUSH_MANAGED_INPUT__?.(seed),
    question("question-first", { conversationId: GENERAL }),
  );
  await expect(page.locator('[data-pending-id="question-first"]')).toHaveCount(
    1,
  );
  await page.evaluate(() =>
    (window as Bridge).__BUZZ_E2E_WITHDRAW_MANAGED_INPUT__?.("question-first"),
  );
  await expect(page.locator('[data-pending-id="question-first"]')).toHaveCount(
    0,
  );
  await page.evaluate(
    (seed) => (window as Bridge).__BUZZ_E2E_PUSH_MANAGED_INPUT__?.(seed),
    question("question-next", { conversationId: GENERAL }),
  );
  await expect(page.locator('[data-pending-id="question-next"]')).toHaveCount(
    1,
  );
  // Withdrawn is never answered: nothing was sent for it.
  const resolves = await page.evaluate(() =>
    ((window as Bridge).__BUZZ_E2E_COMMANDS__ ?? []).filter(
      (command) => command === "resolve_managed_input",
    ),
  );
  expect(resolves).toHaveLength(0);
});

test("the card in its conversation says when it was asked", async ({
  page,
}) => {
  await boot(page, {
    managedInputs: [
      question(
        "question-old",
        { conversationId: GENERAL },
        Date.now() - 12 * MINUTE,
      ),
    ],
  });
  const card = page.locator('[data-pending-id="question-old"]');
  const stack = page.getByTestId("room-stack");
  const held = stack.getByTestId("pending-held");
  if (await held.isVisible()) await held.click();
  await expect(card.getByTestId("ask-asked-at")).toContainText("Asked ");
  await still(page, "wp82-card-asked");
});

test("Needs you says how long each card has waited", async ({ page }) => {
  await boot(page, {
    hash: "/needs-you",
    managedInputs: [
      question(
        "question-30s",
        { conversationId: GENERAL },
        Date.now() - 30_000,
      ),
      question(
        "question-12m",
        { conversationId: GENERAL },
        Date.now() - 12 * MINUTE,
      ),
      question(
        "question-3h",
        { conversationId: GENERAL },
        Date.now() - 3 * 60 * MINUTE - 5_000,
      ),
    ],
  });
  await expect(page.getByTestId("needs-you-card")).toBeVisible({
    timeout: 20_000,
  });
  const note = (id: string) =>
    page
      .locator(`[data-needs-key="question:${id}"]`)
      .getByTestId("needs-you-waiting");
  await expect(note("question-30s")).toHaveText("now");
  await expect(note("question-12m")).toHaveText("Waiting 12 min");
  await expect(note("question-3h")).toHaveText("Waiting 3 hours");
  // One home each: the list says how long, never when it was asked.
  await expect(page.getByTestId("ask-asked-at")).toHaveCount(0);
  await still(page, "wp82-needs-you");
});

/** An approval for the owner, as the host lists it. Made-up words. */
function approval(pendingId: string, askedAtMs: number) {
  return {
    askedAtMs,
    offer: { alwaysHere: false, deny: true, once: true, projectLabel: null },
    pendingId,
    request: {
      acp_request_id: `acp-${pendingId}`,
      action_preview: null,
      conversation_id: GENERAL,
      options: [
        { kind: "allow_once", name: "Allow once", option_id: "allow" },
        { kind: "reject_once", name: "Reject", option_id: "reject" },
      ],
      protocol: "luca.managed.permission.v1" as const,
      resident_pubkey: LUCA,
      session_epoch: 1,
      title: "Water the tomatoes",
      turn_id: `turn-${pendingId}`,
    },
  };
}

function commands(page: Page) {
  return page.evaluate(() => (window as Bridge).__BUZZ_E2E_COMMANDS__ ?? []);
}

test("an approval waiting twelve minutes says so, and can still be answered", async ({
  page,
}) => {
  await boot(page, {
    hash: "/needs-you",
    managedPermissions: [
      approval("approval-waiting", Date.now() - 12 * MINUTE),
    ],
  });
  const row = page.locator('[data-needs-key="permission:approval-waiting"]');
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row.getByTestId("needs-you-waiting")).toHaveText(
    "Waiting 12 min",
  );
  await row.getByTestId("needs-you-permission-once").click();
  await expect
    .poll(async () =>
      (await commands(page)).includes("resolve_managed_permission"),
    )
    .toBe(true);
  await expect(row).toHaveCount(0, { timeout: 10_000 });
});

test("a question raised three minutes ago can still be answered", async ({
  page,
}) => {
  await boot(page, {
    managedInputs: [
      question(
        "question-three-minutes",
        { conversationId: GENERAL },
        Date.now() - 3 * MINUTE,
      ),
    ],
  });
  const held = page.getByTestId("room-stack").getByTestId("pending-held");
  if (await held.isVisible()) await held.click();
  const card = page.locator('[data-pending-id="question-three-minutes"]');
  await expect(card).toBeVisible();
  await expect(card.getByTestId("ask-asked-at")).toContainText("Asked ");
  // In the room the row opens its form under it, then sends.
  await card.getByTestId("needs-you-question-answer").click();
  await card
    .getByRole("textbox", { name: "Your answer" })
    .fill("Yes, on Sundays.");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  await expect
    .poll(async () =>
      (await commands(page)).filter(
        (command) => command === "resolve_managed_input",
      ),
    )
    .toHaveLength(1);
  await expect(card).toHaveCount(0, { timeout: 10_000 });
});

test("a question that ran out leaves one trail line, as an approval does", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(
    (seed) => (window as Bridge).__BUZZ_E2E_PUSH_MANAGED_INPUT__?.(seed),
    question("question-ran-out", { conversationId: GENERAL }),
  );
  const card = page.locator('[data-pending-id="question-ran-out"]');
  await expect(card).toHaveCount(1);
  // Twelve hours pass unanswered. The host takes the card down, writes the
  // same line an approval leaves, and the turn ends as failed.
  const ranOut = Date.now();
  const trace: ActivityTrace = {
    conversationId: GENERAL,
    residentPubkey: LUCA,
    dispatchReceiptId: "ran-out-dispatch",
    turnId: "ran-out-turn",
    finalMessageId: null,
    responseSurface: "timeline",
    startedAt: ranOut - 12 * 60 * MINUTE - 2 * MINUTE,
    endedAt: ranOut,
    status: "failed",
    entries: [
      {
        id: "read",
        sequence: 1,
        kind: "activity",
        status: "done",
        text: "Reading garden-rota.md",
        roomText: "Reading a file",
      },
      {
        id: "permission-1",
        sequence: 2,
        kind: "permission",
        status: "failed",
        text: "No answer in time",
        roomText: "No answer in time",
      },
    ],
    truncated: false,
  };
  await page.evaluate(
    ({ pendingId, traces }) => {
      (window as Bridge).__BUZZ_E2E_WITHDRAW_MANAGED_INPUT__?.(pendingId);
      const mock = window.__BUZZ_E2E__?.mock;
      if (!mock) throw new Error("Mock native commands are unavailable.");
      mock.activityTraces = traces;
      // The host's event is body-free; the page reads the list again.
      window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
        "luca://activity-trace-changed",
        null,
      );
    },
    { pendingId: "question-ran-out", traces: [trace] },
  );
  await expect(card).toHaveCount(0);
  const record = page.locator('[data-activity-trace="ran-out-dispatch"]');
  await expect(record).toBeVisible({ timeout: 10_000 });
  // Luca stopped waiting; its work did not fail. Twelve hours and two
  // minutes read as whole hours.
  const heading = record.locator("[data-activity-trace-summary]");
  await expect(heading).toHaveText("Luca stopped waiting after 12h · 1 step");
  await expect(heading).not.toContainText("failed");
  await record.locator("summary").click();
  // The same line an approval that ran out leaves, and nothing more: nobody
  // declined it.
  const line = record.locator('li[data-activity-kind="permission"]');
  await expect(line).toHaveText(["No answer in time"]);
  await expect(line).not.toContainText("declined");
  await expect(
    page.locator('li[data-activity-kind="permission"]', {
      hasText: "No answer in time",
    }),
  ).toHaveCount(1);
  // The question's own words are never in the trail.
  await expect(page.locator("body")).not.toContainText(SECRET);
  await still(page, "ran-out-question");
});
