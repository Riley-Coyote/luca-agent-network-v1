import { mkdirSync, writeFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { installMockBridge, TEST_IDENTITIES } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-78 · the editor keeps its own rules.
 *
 * The editor library adds its base sheet to the page and takes it away when
 * one editor is destroyed while it sees no other. The app keeps the same sheet
 * itself, so a message box keeps spaces and line breaks whatever the library
 * does. Switching chats keeps the same editor (measured: `remounted` stays
 * false on every switch), so this cannot force that moment; the hand-off
 * spec's failed-send test is the flow that met it before the app's copy.
 */

const DM_ID = "f48efb06-0c93-5025-aac9-2e646bb6bfa8";
const LUCA = TEST_IDENTITIES.alice.pubkey;
const RESULTS =
  process.env.WP78_RESULTS ??
  "/private/tmp/claude-501/s/366937360359/scratchpad/map-dec4/wp78/results";
const SIDE = process.env.WP78_SIDE ?? "with-copy";

test.beforeAll(() => mkdirSync(RESULTS, { recursive: true }));

async function open(page: Page, warnings: string[]) {
  page.on("console", (message) => {
    if (message.text().includes("white-space"))
      warnings.push(`${message.type()} ${message.text().slice(0, 200)}`);
  });
  await page.setViewportSize({ width: 1311, height: 995 });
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
  });
  await page.goto(`/#/channels/${DM_ID}`);
  await expect(page.getByTestId("message-input")).toBeVisible({
    timeout: 60_000,
  });
}

/** Marks the editor showing now, and reports whether the last mark is gone
 *  (a new editor mounted) and whether the library's own sheet is on the page. */
async function markEditor(page: Page, name: string) {
  return page.evaluate((mark) => {
    const editors = [...document.querySelectorAll<HTMLElement>(".tiptap")];
    const remounted = !editors.some((editor) => editor.dataset.wp78);
    for (const editor of editors) editor.dataset.wp78 = mark;
    return {
      editors: editors.length,
      remounted,
      librarySheet: Boolean(document.querySelector("style[data-tiptap-style]")),
    };
  }, name);
}

test("the message box keeps two spaces and a pasted line break after switching chats, with no white-space warning", async ({
  page,
}) => {
  const warnings: string[] = [];
  await open(page, warnings);
  const input = page.getByTestId("message-input");
  await input.click();
  await page.keyboard.type("first box");
  const switches: Array<Record<string, unknown>> = [];
  await markEditor(page, "start");
  for (let round = 1; round <= 4; round += 1) {
    for (const channel of ["general", "random", "alice-tyler"]) {
      if (channel === "alice-tyler")
        await page.evaluate((id) => {
          window.location.hash = `#/channels/${id}`;
        }, DM_ID);
      else
        await page
          .getByRole("button", { name: new RegExp(`^${channel}(, unread)?$`) })
          .click();
      await expect(page.getByTestId("message-input")).toBeVisible();
      await page.getByTestId("message-input").click();
      await page.keyboard.type("x");
      switches.push({
        round,
        channel,
        ...(await markEditor(page, `${round}-${channel}`)),
      });
    }
  }
  await page.getByTestId("message-input").click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("two  spaces");
  await page.getByTestId("message-input").evaluate((element) => {
    const data = new DataTransfer();
    data.setData("text/plain", "pasted first line\npasted second line");
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    );
  });
  const editor = page.locator(".tiptap").first();
  const result = await editor.evaluate((element) => ({
    whiteSpace: getComputedStyle(element).whiteSpace,
    text: element.textContent ?? "",
    paragraphs: element.querySelectorAll("p").length,
    breaks: element.querySelectorAll("br:not(.ProseMirror-trailingBreak)")
      .length,
    librarySheet: Boolean(document.querySelector("style[data-tiptap-style]")),
  }));
  writeFileSync(
    `${RESULTS}/editor-own-rules-${SIDE}.json`,
    JSON.stringify({ result, warnings, switches }, null, 2),
  );
  expect(result.whiteSpace).toBe("break-spaces");
  expect(result.text).toContain("two  spaces");
  expect(result.text).toContain("pasted first line");
  expect(result.text).toContain("pasted second line");
  // The pasted line break is kept: two blocks, or a break between them.
  expect(result.paragraphs + result.breaks).toBeGreaterThanOrEqual(2);
  expect(warnings).toEqual([]);
});
