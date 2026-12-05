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
 *
 * The library may already have taken its sheet away itself by the time the
 * box shows (an editor destroyed while it saw no other), so the start does not
 * depend on catching it: every sheet the library adds is counted from before
 * the app loads, the sheet is removed if it is still there, and the count
 * proves the selector found the library's sheet at all.
 */

const LIBRARY_SHEET = "style[data-tiptap-style]";

type SheetWatch = { __libraryEditorSheetsAdded?: number };

async function countLibrarySheets(page: Page) {
  await page.addInitScript((selector) => {
    const watch = window as unknown as SheetWatch;
    watch.__libraryEditorSheetsAdded = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof Element && node.matches(selector))
            watch.__libraryEditorSheetsAdded =
              (watch.__libraryEditorSheetsAdded ?? 0) + 1;
    }).observe(document, { childList: true, subtree: true });
  }, LIBRARY_SHEET);
}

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
  await countLibrarySheets(page);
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

  // Before any typing: take the library's own sheet off the page, if the
  // library has not taken it away already.
  const { added, removed } = await page.evaluate((selector) => {
    const sheets = [...document.querySelectorAll(selector)];
    for (const sheet of sheets) sheet.remove();
    return {
      added: (window as unknown as SheetWatch).__libraryEditorSheetsAdded ?? 0,
      removed: sheets.length,
    };
  }, LIBRARY_SHEET);
  expect(
    added,
    "the library added its sheet at some point, so the selector is right",
  ).toBeGreaterThanOrEqual(1);
  await expect(page.locator(LIBRARY_SHEET)).toHaveCount(0);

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

  const result = await editor.evaluate((element, selector) => {
    const style = getComputedStyle(element);
    return {
      whiteSpace: style.whiteSpace,
      fontVariantLigatures: style.fontVariantLigatures,
      text: element.textContent ?? "",
      paragraphs: element.querySelectorAll("p").length,
      breaks: element.querySelectorAll("br:not(.ProseMirror-trailingBreak)")
        .length,
      librarySheets: document.querySelectorAll(selector).length,
    };
  }, LIBRARY_SHEET);
  writeFileSync(
    `${RESULTS}/editor-own-rules-${SIDE}.json`,
    JSON.stringify({ added, removed, result, warnings }, null, 2),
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
