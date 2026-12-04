import { mkdirSync, writeFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { installMockBridge, TEST_IDENTITIES } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-78 · the editor keeps its own rules.
 *
 * The editor library adds its base sheet to the page as
 * `<style data-tiptap-style>` (@tiptap/core createStyleTag) and takes it away
 * when one editor is destroyed while it sees no other. The app carries the
 * same sheet itself, so the message box is right even when the library's is
 * gone. This takes the library's sheet off before the first key: ProseMirror
 * checks the editor's white-space on its first input, once per editor.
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

test("the message box keeps spaces, line breaks and its other rules with the library's sheet gone", async ({
  page,
}) => {
  const warnings: string[] = [];
  await open(page, warnings);
  const editor = page.locator(".tiptap").first();
  await expect(editor).toBeVisible();

  // Before any typing: take the library's own sheet off the page.
  const removed = await page.evaluate(() => {
    const sheets = [...document.querySelectorAll("style[data-tiptap-style]")];
    for (const sheet of sheets) sheet.remove();
    return sheets.length;
  });
  expect(removed, "the library's sheet was on the page to remove").toBe(1);
  await expect(page.locator("style[data-tiptap-style]")).toHaveCount(0);

  // The first input: two spaces, then a pasted two-line text.
  await editor.click();
  await page.keyboard.type("two  spaces");
  await editor.evaluate((element) => {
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
  await expect(editor).toContainText("pasted second line");

  const result = await editor.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      whiteSpace: style.whiteSpace,
      fontVariantLigatures: style.fontVariantLigatures,
      text: element.textContent ?? "",
      paragraphs: element.querySelectorAll("p").length,
      breaks: element.querySelectorAll("br:not(.ProseMirror-trailingBreak)")
        .length,
      librarySheets: document.querySelectorAll("style[data-tiptap-style]")
        .length,
    };
  });
  writeFileSync(
    `${RESULTS}/editor-own-rules-${SIDE}.json`,
    JSON.stringify({ removed, result, warnings }, null, 2),
  );
  expect.soft(result.librarySheets, "the library's sheet stayed off").toBe(0);
  expect
    .soft(result.whiteSpace, "the editor keeps spaces and breaks as typed")
    .toBe("break-spaces");
  expect
    .soft(result.text, "both typed spaces are kept")
    .toContain("two  spaces");
  expect
    .soft(
      result.paragraphs + result.breaks,
      "the pasted line break is kept: two blocks, or a break between them",
    )
    .toBeGreaterThanOrEqual(2);
  expect
    .soft(result.fontVariantLigatures, "the sheet's other rules still apply")
    .toBe("none");
  expect.soft(warnings, "no white-space warning in the console").toEqual([]);
});
