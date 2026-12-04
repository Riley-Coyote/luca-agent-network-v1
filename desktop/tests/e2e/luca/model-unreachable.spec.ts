import { mkdirSync } from "node:fs";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge, TEST_IDENTITIES } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-73 · the conversation says when the model can't be reached.
 *
 * Claude's adapter drops its own retry notices, so a turn whose model is out
 * of reach used to say "thinking" for as long as the helper fed it liveness.
 * The desktop now checks for itself while a turn is silent and says only what
 * it checked. The mock bridge answers the check; time is the test's own clock.
 *
 * In the real app every managed turn that starts gets a native activity trace,
 * and the row's live header is that trace (its phrase and its sandpile mark).
 * The turns here get one too, as the native side would publish it. One test
 * runs without it, for the header word a trace-less row shows.
 *
 * Said once: while a turn is live the words are on screen in exactly one
 * place — the header of a row with no text yet, the status line of a row that
 * has begun writing — and the shelf does not show a working resident. Its
 * ending is the shelf's failed item, with Retry.
 */

const CHANNEL_ID = "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50";
const PRESENTATION_EVENT = "luca://managed-presentation";
const CHECK = "probe_model_reachability";
const CLAUDE = TEST_IDENTITIES.alice.pubkey;
const T0 = new Date("2026-12-03T22:00:00.000Z");
const STILLS =
  process.env.WP73_STILLS ??
  "/private/tmp/claude-501/s/366937360359/scratchpad/stills73c";

const CANT_REACH = "Can’t reach Claude · Still trying";
const THINKING = "Thinking";
const WRITING = "Writing";
const COULDNT_REACH = "Couldn’t reach Claude · Check your connection";

type Mode = "reachable" | "unreachable" | "unknown" | "hang" | "throw";

type Turn = {
  page: Page;
  receiptId: string;
  sequence: number;
  /** Desktop clock at the turn's last frame that was not liveness: where
   *  its silence starts. */
  quietSince: number;
  /** Desktop clock, in ms since `quietSince`. */
  at: number;
  trace: boolean;
};

function desktopNow(page: Page) {
  return page.evaluate(() => Date.now());
}

async function open(page: Page, errors: string[]) {
  page.on("pageerror", (error) => errors.push(`pageerror ${error.message}`));
  page.on("console", (message) => {
    // The headless GPU's own driver notes are the browser's, not the app's.
    if (message.text().includes("GL Driver Message")) return;
    if (message.type() === "error" || message.type() === "warning")
      errors.push(`${message.type()} ${message.text().slice(0, 300)}`);
  });
  await page.setViewportSize({ width: 1316, height: 917 });
  await page.emulateMedia({ colorScheme: "dark" });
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
        channelNames: ["general"],
        name: "Claude Code",
        pubkey: CLAUDE,
        status: "running",
      },
    ],
  });
  await page.clock.install({ time: T0 });
  await page.goto(`/#/channels/${CHANNEL_ID}`);
  await expect(page.getByTestId("message-input")).toBeVisible({
    timeout: 20_000,
  });
}

async function setCheck(page: Page, mode: Mode) {
  await page.evaluate((next) => {
    (
      window as Window & {
        __BUZZ_E2E_SET_MODEL_REACHABILITY__?: (mode: string) => void;
      }
    ).__BUZZ_E2E_SET_MODEL_REACHABILITY__?.(next);
  }, mode);
}

async function checkCalls(page: Page) {
  return page.evaluate(
    (name) =>
      (window.__BUZZ_E2E_COMMANDS__ ?? []).filter((command) => command === name)
        .length,
    CHECK,
  );
}

async function emit(turn: Turn, kind: string, extra: object = {}) {
  turn.sequence += 1;
  if (kind !== "liveness") {
    turn.quietSince = await desktopNow(turn.page);
    turn.at = 0;
  }
  await turn.page.evaluate(
    ({ eventName, frame }) =>
      window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(eventName, frame),
    {
      eventName: PRESENTATION_EVENT,
      frame: {
        protocol: "luca.managed.presentation.v1",
        kind,
        resident_pubkey: CLAUDE,
        conversation_id: CHANNEL_ID,
        turn_id: "wp73-turn",
        dispatch_receipt_id: turn.receiptId,
        session_epoch: 7,
        sequence: turn.sequence,
        ...extra,
      },
    },
  );
  await settle(turn.page);
}

/** Let a resolved check and the paint after it land, without moving the
 *  turn's own clock past the moment being asserted. */
async function settle(page: Page) {
  for (let index = 0; index < 4; index += 1) {
    await page.evaluate(
      () => new Promise((resolve) => queueMicrotask(resolve)),
    );
    await page.clock.runFor(50);
  }
}

/** Silence: a liveness frame every ten seconds and nothing else. Each step
 *  lands on an exact second after the last real frame, whatever the settling
 *  between steps cost, so "15 s of silence" is exactly that. */
async function silence(turn: Turn, ms: number) {
  for (let step = 0; step < ms; step += 1_000) {
    turn.at += 1_000;
    const lag = turn.quietSince + turn.at - (await desktopNow(turn.page));
    if (lag > 0) await turn.page.clock.fastForward(lag);
    if (turn.at % 10_000 === 0) await emit(turn, "liveness");
    else await settle(turn.page);
  }
}

/** Publish the native activity trace for this turn, as the native side does
 *  when it observes the turn's frames. */
async function publishTrace(
  turn: Turn,
  status: "working" | "failed" = "working",
) {
  await turn.page.evaluate(
    ({ conversationId, residentPubkey, dispatchReceiptId, traceStatus }) => {
      const mock = window.__BUZZ_E2E__?.mock;
      if (!mock) throw new Error("Mock native configuration is unavailable.");
      const now = Date.now();
      const previous = mock.activityTraces?.find(
        (trace) => trace.dispatchReceiptId === dispatchReceiptId,
      );
      mock.activityTraces = [
        {
          conversationId,
          residentPubkey,
          dispatchReceiptId,
          turnId: "wp73-turn",
          finalMessageId: null,
          responseSurface: "timeline",
          startedAt: previous?.startedAt ?? now,
          endedAt: traceStatus === "working" ? null : now,
          status: traceStatus,
          entries: [],
          truncated: false,
        },
      ];
      window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
        "luca://activity-trace-changed",
        null,
      );
    },
    {
      conversationId: CHANNEL_ID,
      residentPubkey: CLAUDE,
      dispatchReceiptId: turn.receiptId,
      traceStatus: status,
    },
  );
  await settle(turn.page);
}

async function startTurn(
  page: Page,
  content: string,
  { trace = true }: { trace?: boolean } = {},
): Promise<Turn> {
  await page.getByTestId("message-input").fill(content);
  await page.getByTestId("send-message").click();
  const owner = page
    .getByTestId("message-row")
    .filter({ hasText: content })
    .last();
  await expect(owner).toBeVisible();
  const receiptId = await owner.getAttribute("data-message-id");
  if (!receiptId) throw new Error("Expected an owner event ID.");
  const turn = { page, receiptId, sequence: 0, quietSince: 0, at: 0, trace };
  await emit(turn, "turn_started");
  if (trace) await publishTrace(turn);
  await expect(rowWord(page)).toHaveText(trace ? THINKING : "thinking");
  return turn;
}

/** The failed frame, and the trace the native side settles with it. */
async function fail(turn: Turn) {
  await emit(turn, "failed", { failure: "runtime" });
  if (turn.trace) await publishTrace(turn, "failed");
}

function responseRow(page: Page) {
  return page.locator("[data-managed-response-ui-key]").last();
}
/** The row's live words: the trace header's phrase, or (with no trace) the
 *  header word beside the name. */
function rowWord(page: Page) {
  return responseRow(page).locator(
    '[data-activity-status], [data-testid="resident-activity-word"]',
  );
}

/** Whether the row's mark is moving: the trace's sandpile, two frames apart. */
async function markMoving(page: Page) {
  const canvas = responseRow(page).locator("canvas[data-sandpile-activity]");
  const before = await canvas.evaluate((node) =>
    (node as HTMLCanvasElement).toDataURL(),
  );
  await page.clock.runFor(800);
  const after = await canvas.evaluate((node) =>
    (node as HTMLCanvasElement).toDataURL(),
  );
  return before !== after;
}
function statusLine(page: Page) {
  return responseRow(page).getByTestId("managed-response-status");
}
function shelfLine(page: Page): Locator {
  return page
    .getByTestId(`resident-activity-${CLAUDE}`)
    .locator(".luca-activity-item__label");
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

/** Stop controls a sighted owner can see. */
function stops(page: Page) {
  return page
    .getByRole("button", { name: /^Stop\b/ })
    .filter({ visible: true });
}

/** The words, said exactly once, with one Stop and no working shelf item. */
async function saidOnce(page: Page, text: string) {
  expect(await timesShown(page, text)).toBe(1);
  await expect(stops(page)).toHaveCount(1);
  await expect(page.getByTestId(`resident-activity-${CLAUDE}`)).toHaveCount(0);
}

async function still(page: Page, name: string) {
  mkdirSync(STILLS, { recursive: true });
  await waitForAnimations(page);
  await page.screenshot({ path: `${STILLS}/${name}.png`, caret: "hide" });
}

test.setTimeout(120_000);

/** Every live region that ever carries the words, from the moment this is
 *  installed: `politeness|region|text`. */
async function watchAnnouncements(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as Window & { __WP73_ANNOUNCED__?: string[] }).__WP73_ANNOUNCED__ =
      seen;
    new MutationObserver((records) => {
      for (const record of records) {
        const target =
          record.target instanceof Element
            ? record.target
            : record.target.parentElement;
        const region =
          target?.closest('[role="status"], [role="alert"], [aria-live]') ??
          null;
        if (!region) continue;
        const politeness =
          region.getAttribute("aria-live") ??
          (region.getAttribute("role") === "alert" ? "assertive" : "polite");
        const name =
          region.getAttribute("data-testid") ??
          (region.hasAttribute("data-activity-status")
            ? "activity-status"
            : region.tagName.toLowerCase());
        const text = (region.textContent ?? "").trim();
        if (text.includes("reach")) seen.push(`${politeness}|${name}|${text}`);
      }
    }).observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
}

async function announcements(page: Page) {
  return page.evaluate(
    () =>
      (window as Window & { __WP73_ANNOUNCED__?: string[] })
        .__WP73_ANNOUNCED__ ?? [],
  );
}

async function cellAnimations(page: Page) {
  return responseRow(page)
    .getByTestId("thinking-cells")
    .evaluate((node) =>
      [...node.querySelectorAll("circle")].map(
        (circle) => getComputedStyle(circle).animationName,
      ),
    );
}

test("two failed checks after 15 s of silence say it can't reach Claude, and a good check clears it", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "unreachable");
  const turn = await startTurn(page, "Summarise the open questions.");
  expect(await markMoving(page)).toBe(true);

  await silence(turn, 14_000);
  expect(await checkCalls(page)).toBe(0);
  await silence(turn, 1_000);
  // One failed check shows nothing.
  expect(await checkCalls(page)).toBe(1);
  await expect(rowWord(page)).toHaveText(THINKING);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);

  await silence(turn, 4_000);
  expect(await checkCalls(page)).toBe(1);
  await expect(rowWord(page)).toHaveText(THINKING);

  // The confirming check, 5 s after the first.
  await silence(turn, 1_000);
  expect(await checkCalls(page)).toBe(2);
  // No text yet: the header says it, and nothing else does.
  await expect(rowWord(page)).toHaveText(CANT_REACH);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  await saidOnce(page, "reach");
  // The mark rests: its own still form, while nothing is arriving.
  await expect(
    responseRow(page).locator('[data-activity-waiting="model"]'),
  ).toHaveCount(1);
  expect(await markMoving(page)).toBe(false);
  await still(page, "01-cant-reach-no-text-yet");

  await setCheck(page, "reachable");
  await silence(turn, 15_000);
  expect(await checkCalls(page)).toBe(3);
  await expect(rowWord(page)).toHaveText(THINKING);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  await expect(
    responseRow(page).locator('[data-activity-waiting="model"]'),
  ).toHaveCount(0);
  expect(await markMoving(page)).toBe(true);
  expect(await timesShown(page, "reach")).toBe(0);
  await still(page, "03-cleared");
  expect(errors).toEqual([]);
});

test("the first frame that is not liveness clears it too", async ({ page }) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "unreachable");
  const turn = await startTurn(page, "Draft the reply.");
  await silence(turn, 20_000);
  await expect(rowWord(page)).toHaveText(CANT_REACH);

  await emit(turn, "public_chunk", { public_chunk: "Here is the draft." });
  await expect(responseRow(page)).toContainText("Here is the draft.");
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  await expect(responseRow(page)).not.toContainText("Can’t reach");
  expect(errors).toEqual([]);
});

test("a healthy long think: 60 s of liveness, four good checks, the words never change", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "reachable");
  const turn = await startTurn(page, "Think about this for a while.");
  for (let second = 0; second < 60; second += 5) {
    await silence(turn, 5_000);
    await expect(rowWord(page)).toHaveText(THINKING);
    await expect(statusLine(page)).toHaveCount(0);
    await expect(shelfLine(page)).toHaveCount(0);
  }
  expect(await checkCalls(page)).toBe(4);
  expect(errors).toEqual([]);
});

/** Shift+Tab presses from the message box back to Retry: how far the
 *  keyboard has to travel to reach it. */
async function tabsToRetry(page: Page) {
  await page.getByTestId("message-input").focus();
  for (let presses = 1; presses <= 40; presses += 1) {
    await page.keyboard.press("Shift+Tab");
    const label = await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    );
    if (label === "Retry Claude Code") return presses;
  }
  return -1;
}

let retryTabsToday = -1;

test("a failure with no can't-reach before it reads as today", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "reachable");
  const turn = await startTurn(page, "Check the changelog.");
  await silence(turn, 20_000);
  await fail(turn);
  await expect(shelfLine(page)).toHaveText("Resident stopped unexpectedly");
  await expect(
    page.getByRole("button", { name: "Retry Claude Code" }),
  ).toBeVisible();
  retryTabsToday = await tabsToRetry(page);
  expect(retryTabsToday).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test("the ending is honest: a failure after can't-reach says so, with Retry", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "unreachable");
  const turn = await startTurn(page, "Check the release notes.");
  await silence(turn, 20_000);
  await expect(rowWord(page)).toHaveText(CANT_REACH);

  await fail(turn);
  // A turn that never said a word keeps no row; its ending is the shelf line.
  await expect(shelfLine(page)).toHaveText(COULDNT_REACH);
  const retry = page.getByRole("button", { name: "Retry Claude Code" });
  await expect(retry).toBeVisible();
  await still(page, "04-failed-couldnt-reach-retry");
  // Retry is as far from the message box by keyboard as it is today.
  expect(await tabsToRetry(page)).toBe(retryTabsToday);
  await silence(turn, 30_000);
  expect(await checkCalls(page)).toBe(2);
  expect(errors).toEqual([]);
});

test("a turn that had begun writing: the tail line says it alone, the header drops its word until it clears, then ends honestly", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "unreachable");
  const turn = await startTurn(page, "Write the summary.");
  await emit(turn, "public_chunk", { public_chunk: "The summary so far" });
  await expect(responseRow(page)).toContainText("The summary so far");
  await expect(rowWord(page)).toHaveText(WRITING);
  const nameTop = async () =>
    (await responseRow(page).getByText("Claude Code").first().boundingBox())?.y;
  const topBefore = await nameTop();
  await silence(turn, 20_000);
  // Text has begun: the tail line says it, and the header says nothing of
  // its own beside it. Name, elapsed time and Stop stay.
  await expect(statusLine(page)).toHaveText(CANT_REACH);
  await expect(rowWord(page)).toHaveText("");
  await expect(responseRow(page)).not.toContainText(WRITING);
  await expect(responseRow(page)).toContainText("Claude Code");
  await expect(responseRow(page)).toContainText(/\d+s/);
  // The word steps aside without moving the row.
  expect(await nameTop()).toBe(topBefore);
  await expect(shelfLine(page)).toHaveCount(0);
  await saidOnce(page, "reach");
  await expect(
    responseRow(page).locator('[data-activity-waiting="model"]'),
  ).toHaveCount(1);
  expect(await markMoving(page)).toBe(false);
  await still(page, "02-cant-reach-begun-writing");

  // A good check clears it: the header's word is back, the tail line goes.
  await setCheck(page, "reachable");
  await silence(turn, 15_000);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(rowWord(page)).toHaveText(WRITING);
  expect(await timesShown(page, "reach")).toBe(0);
  expect(await markMoving(page)).toBe(true);

  // It fails within the grace after clearing, so the ending still says why.
  await fail(turn);
  await expect(statusLine(page)).toHaveText(COULDNT_REACH);
  await expect(shelfLine(page)).toHaveText(COULDNT_REACH);
  await expect(responseRow(page)).toContainText("The summary so far");
  await expect(
    page.getByRole("button", { name: "Retry Claude Code" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("an unknown answer (a proxy, or no known address) changes nothing", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "unknown");
  const turn = await startTurn(page, "Look this up.");
  for (let second = 0; second < 60; second += 5) {
    await silence(turn, 5_000);
    await expect(rowWord(page)).toHaveText(THINKING);
    await expect(statusLine(page)).toHaveCount(0);
    await expect(shelfLine(page)).toHaveCount(0);
  }
  expect(await checkCalls(page)).toBe(4);
  expect(await markMoving(page)).toBe(true);
  expect(errors).toEqual([]);
});

test("a check that hangs or throws leaves the row as it was; the turn's frames still apply", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "hang");
  const turn = await startTurn(page, "Take your time.");
  await silence(turn, 40_000);
  expect(await checkCalls(page)).toBeGreaterThan(0);
  await expect(rowWord(page)).toHaveText(THINKING);
  await expect(statusLine(page)).toHaveCount(0);
  await emit(turn, "public_chunk", { public_chunk: "Arrived anyway." });
  await expect(responseRow(page)).toContainText("Arrived anyway.");

  await setCheck(page, "throw");
  await silence(turn, 40_000);
  expect(await checkCalls(page)).toBeGreaterThan(3);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  await emit(turn, "public_chunk", { public_chunk: " And more." });
  await expect(responseRow(page)).toContainText("Arrived anyway. And more.");
  // The thrown checks surface nowhere: not on screen, not as page errors.
  expect(errors.filter((line) => line.startsWith("pageerror"))).toEqual([]);
});

test("announced once, politely; the mark rests under reduced motion as well", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await setCheck(page, "unreachable");
  const turn = await startTurn(page, "Read the thread.");
  await silence(turn, 15_000);
  await watchAnnouncements(page);
  await silence(turn, 5_000);
  await expect(rowWord(page)).toHaveText(CANT_REACH);
  await silence(turn, 10_000);
  const announced = await announcements(page);
  expect(announced.length).toBeGreaterThan(0);
  // One region speaks — the row's own live phrase — and it speaks politely.
  expect([...new Set(announced.map((line) => line.split("|")[1]))]).toEqual([
    "activity-status",
  ]);
  expect([...new Set(announced.map((line) => line.split("|")[0]))]).toEqual([
    "polite",
  ]);
  // Nothing repeats it: no status line, no shelf item.
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  await saidOnce(page, "reach");
  expect(await markMoving(page)).toBe(false);
  expect(errors).toEqual([]);
});

test("without a native trace: the header word says it, its cells rest, and it clears", async ({
  page,
}) => {
  const errors: string[] = [];
  await open(page, errors);
  await setCheck(page, "unreachable");
  const turn = await startTurn(page, "Answer without a trace.", {
    trace: false,
  });
  expect(await cellAnimations(page)).not.toEqual(["none", "none", "none"]);
  await silence(turn, 15_000);
  await expect(rowWord(page)).toHaveText("thinking");
  await watchAnnouncements(page);
  await silence(turn, 5_000);
  await expect(rowWord(page)).toHaveText(CANT_REACH);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  await saidOnce(page, "reach");
  await expect(responseRow(page).getByTestId("thinking-cells")).toHaveAttribute(
    "data-resting",
    "true",
  );
  expect(await cellAnimations(page)).toEqual(["none", "none", "none"]);
  await silence(turn, 5_000);
  expect([
    ...new Set((await announcements(page)).map((line) => line.split("|")[1])),
  ]).toEqual(["resident-activity-word"]);

  // With words already showing there is no header word, so the status line
  // is the one that speaks.
  await emit(turn, "public_chunk", { public_chunk: "Partial answer" });
  await expect(statusLine(page)).toHaveCount(0);
  await silence(turn, 20_000);
  await expect(statusLine(page)).toHaveText(CANT_REACH);
  await expect(rowWord(page)).toHaveCount(0);
  await expect(statusLine(page)).toHaveAttribute("role", "status");
  await saidOnce(page, "reach");

  await setCheck(page, "reachable");
  await silence(turn, 15_000);
  await expect(statusLine(page)).toHaveCount(0);
  await expect(shelfLine(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});
