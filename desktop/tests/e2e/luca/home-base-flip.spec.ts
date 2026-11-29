import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  type Browser,
  expect,
  type Page,
  type Request,
  test,
  type WebSocket,
} from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-67, Home's look: the person's own Now is the headline, the greeting and
 * the sentence its standfirst, and the calm sample shows a drawing. The
 * study's samples and the real page, under the `home-base` override with the
 * shell's frame on. The drawing is a real sketchbook page read at run time
 * from the folder HOME_BASE_DRAWING names (`sample-drawing.png`, and who drew
 * it and when in `sample-drawing.json`) and served to the page by the test,
 * so no one's drawing is ever in this repository. Stills land in
 * HOME_BASE_SHOTS, measures in its `proof`.
 */

const SHOTS = process.env.HOME_BASE_SHOTS ?? "test-results/home-base-flip";
const PROOF = path.join(SHOTS, "proof");
const DRAWING_DIR = process.env.HOME_BASE_DRAWING;
const DRAWING_SRC = "/home-base-sample-drawing.png";
const LUCA = "a".repeat(64);
const CLOCK = new Date("2026-11-28T19:30:00");
const NAME = "What you’re doing now";
const HEADLINE = /^What you’re doing now/;
const CHANGE = "Change what you’re doing now";
const QUESTION = "What are you working on?";
const SAMPLE_NOW = "Getting the beta ready to ship";
/** About 70 characters: over 48, so one size down. */
const LONG_NOW =
  "Getting the beta ready to ship, and the notes for the first ten testers";
/** Near the limit, for a column too narrow for it in two lines. */
const OVERLONG_NOW =
  "Getting the beta ready to ship, with notes for the first ten testers and a site";

type Mode = "dark" | "light";
type State = "full" | "calm" | "real";

test.use({ actionTimeout: 15_000, trace: "off", video: "off" });
test.describe.configure({ timeout: 240_000 });

function measure(key: string, value: unknown) {
  mkdirSync(PROOF, { recursive: true });
  writeFileSync(
    path.join(PROOF, `${key}.json`),
    JSON.stringify(value, null, 2),
  );
}

const sha = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

/** The sample drawing and what is known of it, read from outside the
 *  repository; null when there is none. */
function sampleDrawing() {
  if (!DRAWING_DIR) return null;
  const picture = path.join(DRAWING_DIR, "sample-drawing.png");
  const note = path.join(DRAWING_DIR, "sample-drawing.json");
  if (!existsSync(picture) || !existsSync(note)) return null;
  const png = readFileSync(picture);
  const { by, when } = JSON.parse(readFileSync(note, "utf8")) as {
    by: string;
    when: string;
  };
  // A PNG's size is in its header, after the signature and the chunk's name.
  return {
    by,
    png,
    when,
    height: png.readUInt32BE(20),
    width: png.readUInt32BE(16),
  };
}

async function open(
  browser: Browser,
  {
    drawing = false,
    height = 800,
    mode = "dark",
    scale = 2,
    state = "full",
    width = 1280,
  }: {
    drawing?: boolean;
    height?: number;
    mode?: Mode;
    scale?: number;
    state?: State;
    width?: number;
  } = {},
) {
  const sheet = drawing ? sampleDrawing() : null;
  if (drawing && !sheet)
    throw new Error("No sample drawing: name its folder in HOME_BASE_DRAWING.");
  const context = await browser.newContext({
    colorScheme: mode,
    deviceScaleFactor: scale,
    reducedMotion: "reduce",
    viewport: { width, height },
  });
  await context.clock.install({ time: CLOCK });
  if (sheet)
    await context.route(`**${DRAWING_SRC}`, (route) =>
      route.fulfill({ body: sheet.png, contentType: "image/png" }),
    );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await installMockBridge(page, {
    managedAgents: [
      {
        channelNames: ["general"],
        name: "Luca",
        personaId: "builtin:fizz",
        pubkey: LUCA,
        status: "running",
      },
    ],
  });
  await page.addInitScript(
    ({ drawing, key, light, state }) => {
      const overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      overrides["shell-frame"] = true;
      overrides["home-base"] = true;
      localStorage.setItem(key, JSON.stringify(overrides));
      localStorage.setItem("buzz-theme", light ? "paper" : "vitesse-black");
      localStorage.setItem("buzz-follow-system", "false");
      const runtime = window as Window & {
        __BUZZ_E2E_HOME_BASE_STATE__?: string;
        __BUZZ_E2E_HOME_BASE_DRAWING__?: unknown;
      };
      if (state !== "real") runtime.__BUZZ_E2E_HOME_BASE_STATE__ = state;
      if (drawing) runtime.__BUZZ_E2E_HOME_BASE_DRAWING__ = drawing;
    },
    {
      drawing: sheet
        ? {
            by: sheet.by,
            height: sheet.height,
            src: DRAWING_SRC,
            when: sheet.when,
            width: sheet.width,
          }
        : null,
      key: FEATURE_OVERRIDES_STORAGE_KEY,
      light: mode === "light",
      state,
    },
  );
  await expect(async () => {
    await page.goto("/#/dashboard");
    await expect(page.getByTestId("home-base")).toBeVisible({
      timeout: 20_000,
    });
  }).toPass({ timeout: 60_000 });
  await settle(page);
  return { context, errors, page };
}

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  await waitForAnimations(page);
}

/** Now, typed in its place and kept with Enter; then nothing focused and
 *  the pointer away, for a still. */
async function setNow(page: Page, text: string) {
  const field = page.getByRole("textbox", { name: NAME, exact: true });
  await expect(async () => {
    await page.getByRole("button", { name: HEADLINE }).click();
    await expect(field).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await field.fill(text);
  await field.press("Enter");
  await expect(field).toHaveCount(0);
  await page.evaluate(() =>
    (document.activeElement as HTMLElement | null)?.blur(),
  );
  await page.mouse.move(0, 0);
  await settle(page);
}

async function still(page: Page, file: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ animations: "disabled", caret: "hide", path: file });
  return { file: path.basename(file), hash: sha(file) };
}

/** As tall as the column needs: the window grows by what was hidden. */
async function wholeColumn(page: Page) {
  const scroller = page.locator(".pf-home-scroll");
  const hidden = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  const height = 800 + Math.max(0, Math.ceil(hidden));
  await page.setViewportSize({ width: 1280, height });
  await settle(page);
  expect(
    await scroller.evaluate((el) => el.scrollHeight - el.clientHeight),
  ).toBeLessThanOrEqual(0);
  return height;
}

/** The top, measured: the label, the headline, Change and the standfirst,
 *  each by its box, its type and its ink; the largest type on the page; and
 *  the contrast of each ink on Home's ground. */
async function top(page: Page) {
  return page.evaluate(() => {
    const base = document.querySelector(
      "[data-testid='home-base']",
    ) as HTMLElement;
    const r1 = (value: number) => Math.round(value * 10) / 10;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return {
        x: r1(r.x),
        y: r1(r.y),
        w: r1(r.width),
        h: r1(r.height),
        right: r1(r.right),
        bottom: r1(r.bottom),
      };
    };
    const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (channels: number[]) =>
      channels
        .slice(0, 3)
        .map((value) => {
          const channel = value / 255;
          return channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4;
        })
        .reduce(
          (total, value, index) =>
            total + value * [0.2126, 0.7152, 0.0722][index],
          0,
        );
    const ratio = (a: string, b: string) => {
      const x = luminance(rgb(a));
      const y = luminance(rgb(b));
      return (
        Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) /
        100
      );
    };
    // A text's first line: its glyph run, and its baseline, split by the
    // font's own ascent and descent.
    const firstRun = (el: Element) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !node.textContent?.trim()) node = walker.nextNode();
      if (!node?.parentElement) return null;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()];
      return { node, parent: node.parentElement, rects };
    };
    const baselineOf = (el: Element) => {
      const run = firstRun(el);
      const context = document.createElement("canvas").getContext("2d");
      if (!run || !context || !run.rects[0]) return null;
      const style = getComputedStyle(run.parent);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const metrics = context.measureText(run.node.textContent ?? "");
      const ascent = metrics.fontBoundingBoxAscent;
      const descent = metrics.fontBoundingBoxDescent;
      const rect = run.rects[0];
      return rect.top + (rect.height * ascent) / (ascent + descent);
    };
    const textRight = (el: Element) => {
      const run = firstRun(el);
      return run ? r1(Math.max(...run.rects.map((rect) => rect.right))) : null;
    };
    const ground = getComputedStyle(
      document.querySelector(".pf-dashboard") as Element,
    ).backgroundColor;
    const label = base.querySelector(".pf-home-base-now-label") as HTMLElement;
    const now = base.querySelector(".pf-home-base-now") as HTMLElement;
    const words = now.querySelector("span");
    const change = base.querySelector(
      ".pf-home-base-headline > .pf-home-base-quiet",
    ) as HTMLElement;
    const row = base.querySelector(".pf-home-base-headline") as HTMLElement;
    const standfirst = base.querySelector(".pf-home-base-read") as HTMLElement;
    const style = getComputedStyle(now);
    const leading = Number.parseFloat(style.lineHeight);
    // Every element that holds words of its own, by its type size.
    const sizes = [...base.querySelectorAll<HTMLElement>("*")]
      .filter((el) =>
        [...el.childNodes].some(
          (node) =>
            node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
        ),
      )
      .map((el) => ({
        words: (el.textContent ?? "").trim().slice(0, 32),
        size: Number.parseFloat(getComputedStyle(el).fontSize),
      }))
      .sort((a, b) => b.size - a.size);
    const headlineBaseline = baselineOf(words ?? now);
    const changeBaseline = baselineOf(change);
    const column = box(base);
    return {
      column,
      label: {
        words: label.textContent,
        shown: getComputedStyle(label).visibility,
        caps: getComputedStyle(label).textTransform,
        size: getComputedStyle(label).fontSize,
        ...box(label),
      },
      headline: {
        tag: now.tagName,
        name: now.getAttribute("aria-label"),
        words: words?.textContent ?? (now as HTMLTextAreaElement).value,
        size: style.fontSize,
        leading: style.lineHeight,
        tracking: style.letterSpacing,
        weight: style.fontWeight,
        lines: words
          ? Math.round(words.getBoundingClientRect().height / leading)
          : null,
        cut: words ? words.scrollHeight > words.clientHeight + 1 : null,
        ...box(now),
      },
      change: {
        name: change.getAttribute("aria-label"),
        shown: getComputedStyle(change).visibility,
        // Its word against the column's right edge, and its baseline
        // against the headline's first.
        wordToEdge:
          textRight(change) === null
            ? null
            : r1(column.right - (textRight(change) as number)),
        baselineGap:
          headlineBaseline === null || changeBaseline === null
            ? null
            : Math.round((changeBaseline - headlineBaseline) * 100) / 100,
      },
      // The hairline beside the old Now line: gone.
      mark: {
        shadow: getComputedStyle(row).boxShadow,
        border: getComputedStyle(row).borderLeftWidth,
      },
      standfirst: {
        words: standfirst.textContent?.replace(/\s+/g, " ").trim(),
        size: getComputedStyle(standfirst).fontSize,
        ...box(standfirst),
      },
      largest: sizes.slice(0, 3),
      contrast: {
        headline: ratio(style.color, ground),
        standfirst: ratio(getComputedStyle(standfirst).color, ground),
        label: ratio(getComputedStyle(label).color, ground),
      },
      ground,
    };
  });
}

/** The calm page's drawing and the fold: the sheet, its line and Open, and
 *  "Where you left off" with its first row against the bar. */
async function fold(page: Page) {
  return page.evaluate(() => {
    const base = document.querySelector(
      "[data-testid='home-base']",
    ) as HTMLElement;
    const r1 = (value: number) => Math.round(value * 10) / 10;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return {
        x: r1(r.x),
        y: r1(r.y),
        w: r1(r.width),
        h: r1(r.height),
        right: r1(r.right),
        bottom: r1(r.bottom),
      };
    };
    const scroller = base.closest(".pf-home-scroll") as HTMLElement;
    const barTop =
      document.querySelector(".pf-home-dock")?.getBoundingClientRect().top ??
      Number.POSITIVE_INFINITY;
    const edge = Math.min(barTop, scroller.getBoundingClientRect().bottom);
    const section = [
      ...base.querySelectorAll<HTMLElement>(".pf-home-base-section"),
    ].find((el) => el.querySelector("h2")?.textContent?.startsWith("Where"));
    const label = section?.querySelector("h2");
    const row = section?.querySelector("li");
    const figure = base.querySelector(".pf-home-base-drawing");
    const img = figure?.querySelector("img");
    const caption = figure?.querySelector("figcaption > span");
    const open = figure?.querySelector("figcaption > button");
    const openWord = (() => {
      if (!open?.firstChild) return null;
      const range = document.createRange();
      range.selectNodeContents(open);
      return range.getBoundingClientRect().right;
    })();
    const sheet = img ? getComputedStyle(img) : null;
    const column = box(base);
    return {
      barTop: r1(barTop),
      fold: r1(edge),
      label: label ? box(label) : null,
      firstRow: row ? box(row) : null,
      whole: Boolean(
        label &&
          row &&
          label.getBoundingClientRect().bottom <= edge + 0.5 &&
          row.getBoundingClientRect().bottom <= edge + 0.5,
      ),
      // What is left between the first row and the bar.
      room: row ? r1(edge - row.getBoundingClientRect().bottom) : null,
      column,
      sheet:
        img && sheet
          ? {
              ...box(img),
              leftToColumn: r1(img.getBoundingClientRect().x - column.x),
              loaded: img.complete && img.naturalWidth > 0,
              natural: [img.naturalWidth, img.naturalHeight],
              alt: img.alt,
              radius: sheet.borderRadius,
              shadow: sheet.boxShadow,
              border: sheet.borderTopWidth,
              outline: sheet.outlineStyle,
              backgroundOfFigure: getComputedStyle(figure as Element)
                .backgroundColor,
            }
          : null,
      line: caption?.textContent ?? null,
      lineColour: caption ? getComputedStyle(caption).color : null,
      open: open
        ? {
            words: open.textContent,
            name: open.getAttribute("aria-label"),
            wordToEdge: openWord === null ? null : r1(column.right - openWord),
          }
        : null,
    };
  });
}

/** Everything that left the page while `act` ran: the app's commands, the
 *  events it signed, its requests and its socket frames; and whether any of
 *  them carried `words`. */
async function whatLeaves(page: Page, words: string, act: () => Promise<void>) {
  const requests: string[] = [];
  const frames: string[] = [];
  const onRequest = (request: Request) =>
    requests.push(
      `${request.method()} ${request.url()} ${request.postData() ?? ""}`,
    );
  page.on("request", onRequest);
  const recorded = () =>
    page.evaluate(() => {
      const runtime = window as Window & {
        __BUZZ_E2E_COMMAND_PAYLOADS__?: unknown[];
        __BUZZ_E2E_SIGNED_EVENTS__?: unknown[];
      };
      return {
        commands: (runtime.__BUZZ_E2E_COMMAND_PAYLOADS__ ?? []).length,
        events: (runtime.__BUZZ_E2E_SIGNED_EVENTS__ ?? []).length,
      };
    });
  const before = await recorded();
  const sockets = (socket: WebSocket) =>
    socket.on("framesent", (frame) => frames.push(String(frame.payload)));
  page.on("websocket", sockets);
  await act();
  page.off("request", onRequest);
  page.off("websocket", sockets);
  const after = await page.evaluate(({ commands, events }) => {
    const runtime = window as Window & {
      __BUZZ_E2E_COMMAND_PAYLOADS__?: { command: string; payload: unknown }[];
      __BUZZ_E2E_SIGNED_EVENTS__?: unknown[];
    };
    return {
      commands: (runtime.__BUZZ_E2E_COMMAND_PAYLOADS__ ?? [])
        .slice(commands)
        .map((entry) => ({
          command: entry.command,
          payload: JSON.stringify(entry.payload),
        })),
      events: (runtime.__BUZZ_E2E_SIGNED_EVENTS__ ?? [])
        .slice(events)
        .map((entry) => JSON.stringify(entry)),
    };
  }, before);
  const carries = (value: string) => value.includes(words);
  return {
    commands: after.commands.map((entry) => entry.command),
    events: after.events.length,
    requests: requests.map((request) =>
      request.split(" ").slice(0, 2).join(" "),
    ),
    frames: frames.length,
    carriedTheWords:
      after.commands.some((entry) => carries(entry.payload)) ||
      after.events.some(carries) ||
      requests.some(carries) ||
      frames.some(carries),
  };
}

/** Where the headline's words sit and in what type: as a button and as its
 *  field they must be the same. */
function place(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector(
      "[data-testid='home-base'] .pf-home-base-now",
    ) as HTMLElement;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    // An empty field shows its question in the placeholder's ink.
    const empty = el instanceof HTMLTextAreaElement && !el.value;
    return {
      tag: el.tagName,
      x: Math.round(r.x * 10) / 10,
      y: Math.round(r.y * 10) / 10,
      w: Math.round(r.width * 10) / 10,
      size: s.fontSize,
      leading: s.lineHeight,
      tracking: s.letterSpacing,
      weight: s.fontWeight,
      colour: empty ? getComputedStyle(el, "::placeholder").color : s.color,
    };
  });
}

/** The headline's words alone, as pixels: a crop inside its box. */
async function words(page: Page, file: string, width: number) {
  const box = await page
    .locator("[data-testid='home-base'] .pf-home-base-now")
    .boundingBox();
  if (!box) throw new Error("The headline is not drawn.");
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({
    animations: "disabled",
    caret: "hide",
    clip: { x: box.x, y: box.y + 1, width, height: 30 },
    path: file,
  });
  return sha(file);
}

/** The top, close up: the label, the headline (or its field) and the
 *  standfirst, for looking at a state. */
async function topCrop(page: Page, file: string) {
  const clip = await page.evaluate(() => {
    const base = document
      .querySelector("[data-testid='home-base']")
      ?.getBoundingClientRect();
    const label = document
      .querySelector(".pf-home-base-now-label")
      ?.getBoundingClientRect();
    const standfirst = document
      .querySelector(".pf-home-base-read")
      ?.getBoundingClientRect();
    if (!base || !label || !standfirst) throw new Error("The top is missing.");
    return {
      x: base.x - 24,
      y: label.y - 18,
      width: base.width + 48,
      height: standfirst.bottom + 18 - (label.y - 18),
    };
  });
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ animations: "disabled", clip, path: file });
  return { file: path.basename(file), hash: sha(file) };
}

const storedNow = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("polyphonic-home-now-v1:"))
      .map((key) => localStorage.getItem(key)),
  );

test("the sample day: Now is the headline, the greeting and the sentence its standfirst", async ({
  browser,
}) => {
  const stills = [];
  const measured: Record<string, unknown> = {};
  for (const mode of ["dark", "light"] as const) {
    const { context, errors, page } = await open(browser, { mode });
    await setNow(page, SAMPLE_NOW);
    const shown = await top(page);
    measured[mode] = shown;
    expect(shown.label).toMatchObject({
      words: "Now",
      shown: "visible",
      caps: "uppercase",
    });
    expect(shown.headline).toMatchObject({
      tag: "BUTTON",
      name: `${NAME}: ${SAMPLE_NOW}`,
      words: SAMPLE_NOW,
      size: "28px",
      lines: 1,
    });
    expect(shown.standfirst.words).toBe(
      "Good evening, Riley. Two things are waiting on you. Your agents finished three while you were out.",
    );
    // The largest type on the page is the headline's, and only its.
    expect(shown.largest[0]).toEqual({ words: SAMPLE_NOW, size: 28 });
    expect(shown.largest[1].size).toBeLessThan(28);
    // Change, quiet, ends on the column's edge on the headline's first
    // baseline; the hairline is gone.
    expect(shown.change.name).toBe(CHANGE);
    expect(Math.abs(shown.change.wordToEdge ?? 99)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(shown.change.baselineGap ?? 99)).toBeLessThanOrEqual(0.5);
    expect(shown.mark).toEqual({ shadow: "none", border: "0px" });
    // The top in order: the day, the label, the headline, the standfirst.
    const day = await page.locator(".pf-home-base-day").boundingBox();
    expect(day?.y ?? 0).toBeLessThan(shown.label.y);
    expect(shown.label.bottom).toBeLessThanOrEqual(shown.headline.y);
    expect(shown.headline.bottom).toBeLessThanOrEqual(shown.standfirst.y);
    const height = await wholeColumn(page);
    stills.push({
      height,
      ...(await still(page, path.join(SHOTS, `flip-full-${mode}-tall.png`))),
    });
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("flip-full", { measured, stills });

  // The label, the headline and the standfirst at 3x.
  const { context, errors, page } = await open(browser, { scale: 3 });
  await setNow(page, SAMPLE_NOW);
  const clip = await page.evaluate(() => {
    const base = document
      .querySelector("[data-testid='home-base']")
      ?.getBoundingClientRect();
    const label = document
      .querySelector(".pf-home-base-now-label")
      ?.getBoundingClientRect();
    const standfirst = document
      .querySelector(".pf-home-base-read")
      ?.getBoundingClientRect();
    if (!base || !label || !standfirst) throw new Error("The top is missing.");
    return {
      x: base.x - 24,
      y: label.y - 18,
      width: base.width + 48,
      height: standfirst.bottom + 18 - (label.y - 18),
    };
  });
  const file = path.join(SHOTS, "flip-top-3x.png");
  await page.screenshot({
    animations: "disabled",
    caret: "hide",
    clip,
    path: file,
  });
  measure("flip-top-3x", { file: path.basename(file), hash: sha(file), clip });
  expect(errors).toEqual([]);
  await context.close();
});

test("an empty Now asks; a long one steps down and keeps to two lines", async ({
  browser,
}) => {
  // Empty: no label, the question in the faint ink at the headline's size.
  const empty = await open(browser);
  const emptyTop = await top(empty.page);
  expect(emptyTop.label.shown).toBe("hidden");
  expect(emptyTop.headline).toMatchObject({
    name: NAME,
    words: QUESTION,
    size: "28px",
  });
  const faint = await empty.page.evaluate(() => {
    const now = document.querySelector(".pf-home-base-now") as HTMLElement;
    const label = document.querySelector(".pf-home-base-label") as HTMLElement;
    return [getComputedStyle(now).color, getComputedStyle(label).color];
  });
  expect(faint[0]).toBe(faint[1]);
  const emptyStill = await still(
    empty.page,
    path.join(SHOTS, "flip-empty-now-dark-1280.png"),
  );
  expect(empty.errors).toEqual([]);
  await empty.context.close();

  // Long: about 70 characters, one size down, at most two lines.
  expect(LONG_NOW.length).toBeGreaterThan(48);
  const long = await open(browser);
  await setNow(long.page, LONG_NOW);
  const longTop = await top(long.page);
  expect(longTop.headline).toMatchObject({
    name: `${NAME}: ${LONG_NOW}`,
    words: LONG_NOW,
    size: "20px",
  });
  expect(longTop.headline.lines).toBeLessThanOrEqual(2);
  expect(Math.abs(longTop.change.baselineGap ?? 99)).toBeLessThanOrEqual(0.5);
  const longStill = await still(
    long.page,
    path.join(SHOTS, "flip-long-now-dark-1280.png"),
  );
  expect(long.errors).toEqual([]);
  await long.context.close();

  // Too long for two lines in a narrow column: cut with an ellipsis, the
  // whole of it in the button's name. At the app's smallest window (800
  // wide) ordinary words this long still fit in two, so it is shown at 480.
  const narrow = await open(browser, { height: 800, width: 480 });
  await setNow(narrow.page, OVERLONG_NOW);
  const narrowTop = await top(narrow.page);
  expect(narrowTop.headline).toMatchObject({
    name: `${NAME}: ${OVERLONG_NOW}`,
    lines: 2,
    cut: true,
  });
  const ellipsis = await narrow.page
    .locator(".pf-home-base-now > span")
    .evaluate((el) => getComputedStyle(el).webkitLineClamp);
  const narrowStill = await still(
    narrow.page,
    path.join(PROOF, "flip-overlong-now-480.png"),
  );
  expect(narrow.errors).toEqual([]);
  await narrow.context.close();

  measure("flip-headline-sizes", {
    sample: { characters: SAMPLE_NOW.length, size: "28px" },
    empty: {
      words: emptyTop.headline.words,
      size: emptyTop.headline.size,
      colour: faint[0],
      label: emptyTop.label.shown,
      still: emptyStill,
    },
    long: {
      characters: LONG_NOW.length,
      size: longTop.headline.size,
      leading: longTop.headline.leading,
      tracking: longTop.headline.tracking,
      lines: longTop.headline.lines,
      still: longStill,
    },
    overlong: {
      characters: OVERLONG_NOW.length,
      at: "480 by 800",
      lines: narrowTop.headline.lines,
      cut: narrowTop.headline.cut,
      clamp: ellipsis,
      name: narrowTop.headline.name,
      still: narrowStill,
    },
  });
});

test("Now is edited in place, kept on this Mac, and sent nowhere", async ({
  browser,
}) => {
  const { context, errors, page } = await open(browser);
  const headline = page.getByRole("button", { name: HEADLINE });
  const field = page.getByRole("textbox", { name: NAME, exact: true });
  const change = page.getByRole("button", { name: CHANGE, exact: true });
  const proof: Record<string, unknown> = {};

  // Empty, the question; as its field, the same words in the same place.
  await expect(headline).toHaveAccessibleName(NAME);
  const asButton = await place(page);
  const questionPixels = await words(
    page,
    path.join(PROOF, "flip-edit-question-button.png"),
    420,
  );
  await headline.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("placeholder", QUESTION);
  const asField = await place(page);
  const questionFieldPixels = await words(
    page,
    path.join(PROOF, "flip-edit-question-field.png"),
    420,
  );
  expect({ ...asField, tag: "" }).toEqual({ ...asButton, tag: "" });
  // The words do not jump: the same pixels, as a button and as a field.
  expect(questionFieldPixels).toBe(questionPixels);
  proof.question = {
    button: asButton,
    field: asField,
    samePixels: questionPixels === questionFieldPixels,
  };

  // Typed, and kept with Enter: nothing leaves the page.
  const typed = "Mapping what Home should hold";
  proof.kept = await whatLeaves(page, typed, async () => {
    await page.keyboard.type(typed, { delay: 20 });
    await page.keyboard.press("Enter");
    await expect(field).toHaveCount(0);
  });
  await expect(headline).toHaveAccessibleName(`${NAME}: ${typed}`);
  await expect(headline).toBeFocused();
  expect(await storedNow(page)).toEqual([typed]);

  // Its field shows the words where the headline had them.
  await page.mouse.move(0, 0);
  const keptButton = await place(page);
  const keptPixels = await words(
    page,
    path.join(PROOF, "flip-edit-words-button.png"),
    420,
  );
  await headline.click();
  await expect(field).toHaveValue(typed);
  proof.fieldStill = await topCrop(
    page,
    path.join(PROOF, "flip-now-field.png"),
  );
  const keptField = await place(page);
  const keptFieldPixels = await words(
    page,
    path.join(PROOF, "flip-edit-words-field.png"),
    420,
  );
  expect({ ...keptField, tag: "" }).toEqual({ ...keptButton, tag: "" });
  expect(keptFieldPixels).toBe(keptPixels);
  proof.words = {
    button: keptButton,
    field: keptField,
    samePixels: keptPixels === keptFieldPixels,
  };
  // Escape leaves it as it was, and gives focus back to what began it.
  await page.keyboard.type(" and the notes");
  await page.keyboard.press("Escape");
  await expect(headline).toHaveAccessibleName(`${NAME}: ${typed}`);
  await expect(headline).toBeFocused();
  await change.click();
  await expect(field).toBeFocused();
  await page.keyboard.type(" and the notes");
  await page.keyboard.press("Escape");
  await expect(headline).toHaveAccessibleName(`${NAME}: ${typed}`);
  await expect(change).toBeFocused();

  // Kept after a reload. (Wait for the bar first: in its first second it
  // takes focus back when it is enabled again, MessageComposer's own way.)
  await page.reload();
  await expect(page.getByTestId("home-base")).toBeVisible({ timeout: 20_000 });
  await settle(page);
  await expect(headline).toHaveAccessibleName(`${NAME}: ${typed}`);
  proof.afterReload = await page
    .locator(".pf-home-base-now > span")
    .textContent();

  // 80 characters at most.
  await headline.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("x".repeat(90));
  proof.limit = (await field.inputValue()).length;
  expect(proof.limit).toBe(80);
  await page.keyboard.press("Escape");

  // Leaving the field keeps what it holds.
  await headline.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(SAMPLE_NOW);
  await page.locator(".pf-home-base-day").click();
  await expect(headline).toHaveAccessibleName(`${NAME}: ${SAMPLE_NOW}`);

  // Emptied, it clears: the question again, with nothing kept.
  proof.cleared = await whatLeaves(page, SAMPLE_NOW, async () => {
    await headline.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await expect(field).toHaveCount(0);
  });
  await expect(headline).toHaveAccessibleName(NAME);
  await expect(page.locator(".pf-home-base-now > span")).toHaveText(QUESTION);
  expect(await storedNow(page)).toEqual([]);
  await page.reload();
  await expect(page.getByTestId("home-base")).toBeVisible({ timeout: 20_000 });
  await settle(page);
  await expect(headline).toHaveAccessibleName(NAME);

  // By the keyboard: the headline is a button, Enter makes it a field.
  await headline.focus();
  await page.keyboard.press("Enter");
  await expect(field).toBeFocused();
  await page.keyboard.type(SAMPLE_NOW);
  await page.keyboard.press("Enter");
  await expect(headline).toBeFocused();
  await expect(headline).toHaveAccessibleName(`${NAME}: ${SAMPLE_NOW}`);
  const ring = await headline.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      focusVisible: el.matches(":focus-visible"),
      outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineOffset}`,
    };
  });
  proof.keyboard = {
    ...ring,
    still: await topCrop(page, path.join(PROOF, "flip-now-focused.png")),
  };
  expect(ring.outline).toBe("solid 2px 3px");

  for (const part of [proof.kept, proof.cleared] as Awaited<
    ReturnType<typeof whatLeaves>
  >[]) {
    expect(part.carriedTheWords).toBe(false);
    expect(part.commands).toEqual([]);
    expect(part.events).toBe(0);
    expect(part.requests).toEqual([]);
    expect(part.frames).toBe(0);
  }
  measure("flip-now-edit", proof);
  expect(errors).toEqual([]);
  await context.close();
});

test("a calm day shows the drawing it was handed, a sheet on the ground", async ({
  browser,
}) => {
  test.skip(!sampleDrawing(), "No sample drawing to show.");
  const drawing = sampleDrawing();
  const results: Record<string, unknown> = {};
  for (const mode of ["dark", "light"] as const) {
    const { context, errors, page } = await open(browser, {
      drawing: true,
      mode,
      state: "calm",
    });
    await setNow(page, SAMPLE_NOW);
    const sheet = page.locator(".pf-home-base-drawing img");
    await expect
      .poll(() =>
        sheet.evaluate(
          (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
        ),
      )
      .toBe(true);
    await settle(page);
    const shown = await fold(page);
    results[mode] = shown;
    // After the standfirst, before "Where you left off".
    const order = await page.evaluate(() => {
      const base = document.querySelector(
        "[data-testid='home-base']",
      ) as HTMLElement;
      return [...base.children].map((el) => el.className.split(" ")[0]);
    });
    expect(order.slice(0, 3)).toEqual([
      "pf-home-base-head",
      "pf-home-base-drawing",
      "pf-home-base-section",
    ]);
    expect(shown.whole).toBe(true);
    expect(shown.room).toBeGreaterThanOrEqual(0);
    expect(shown.sheet).toMatchObject({
      loaded: true,
      leftToColumn: 0,
      alt: `A drawing by ${drawing?.by}.`,
      radius: "6px",
      border: "0px",
    });
    expect(shown.sheet?.shadow).not.toBe("none");
    // One shadow: no second layer.
    expect(shown.sheet?.shadow.split(/,(?![^(]*\))/)).toHaveLength(1);
    expect(shown.line).toBe(`${drawing?.by} drew this on October 25.`);
    expect(shown.open).toMatchObject({
      words: "Open",
      name: `Open ${drawing?.by}’s drawing`,
    });
    expect(Math.abs(shown.open?.wordToEdge ?? 99)).toBeLessThanOrEqual(0.5);
    // Open does nothing in the study.
    const url = page.url();
    await page
      .getByRole("button", { name: `Open ${drawing?.by}’s drawing` })
      .click();
    await page.waitForTimeout(300);
    expect(page.url()).toBe(url);
    await page.mouse.move(0, 0);
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await settle(page);
    results[`${mode}Still`] = await still(
      page,
      path.join(SHOTS, `flip-calm-${mode}-1280.png`),
    );
    expect(errors).toEqual([]);
    await context.close();
  }
  // The full day shows none, even when a drawing was handed in.
  const full = await open(browser, { drawing: true });
  await expect(full.page.locator(".pf-home-base-drawing")).toHaveCount(0);
  expect(full.errors).toEqual([]);
  await full.context.close();
  measure("flip-calm-fold", {
    drawing: drawing
      ? {
          by: drawing.by,
          when: drawing.when,
          size: [drawing.width, drawing.height],
        }
      : null,
    ...results,
  });
});

test("with no drawing, the calm page is as it was", async ({ browser }) => {
  const { context, errors, page } = await open(browser, { state: "calm" });
  await expect(page.getByTestId("home-base")).toHaveAttribute(
    "data-state",
    "calm",
  );
  await expect(page.locator(".pf-home-base-drawing")).toHaveCount(0);
  await expect(page.getByRole("img", { name: /^A drawing by/ })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Where you left off" }),
  ).toBeVisible();
  measure(
    "flip-calm-no-drawing",
    await still(page, path.join(PROOF, "flip-calm-no-drawing-dark-1280.png")),
  );
  expect(errors).toEqual([]);
  await context.close();
});

test("the real page: Now is its headline too, and a calm day there shows no drawing", async ({
  browser,
}) => {
  test.skip(!sampleDrawing(), "No sample drawing to hand in.");
  const { context, errors, page } = await open(browser, {
    drawing: true,
    state: "real",
  });
  await expect(page.getByTestId("home-base")).toHaveAttribute(
    "data-state",
    "real",
  );
  // A person's name, and nothing said anywhere: the calm page.
  await page.evaluate(async () => {
    const runtime = window as typeof window & {
      __BUZZ_E2E_INVOKE_MOCK_COMMAND__?: (
        command: string,
        input?: unknown,
      ) => Promise<unknown>;
      __BUZZ_E2E_QUERY_CLIENT__?: {
        invalidateQueries: (input: { queryKey: string[] }) => Promise<void>;
      };
    };
    const mock = runtime.__BUZZ_E2E_INVOKE_MOCK_COMMAND__;
    const client = runtime.__BUZZ_E2E_QUERY_CLIENT__;
    if (!mock || !client) throw new Error("The mock bridge is unavailable.");
    await mock("update_profile", { displayName: "Riley" });
    const channels = (await mock("get_channels")) as {
      id: string;
      last_message_at: string | null;
    }[];
    for (const channel of channels)
      if (channel.last_message_at)
        await mock("archive_channel", { channelId: channel.id });
    await client.invalidateQueries({ queryKey: ["profile"] });
    await client.invalidateQueries({ queryKey: ["channels"] });
  });
  await settle(page);
  await expect(page.locator(".pf-home-base-now > span")).toHaveText(QUESTION);
  await setNow(page, SAMPLE_NOW);
  const shown = await top(page);
  expect(shown.headline).toMatchObject({
    name: `${NAME}: ${SAMPLE_NOW}`,
    size: "28px",
  });
  await expect(page.locator(".pf-home-base-read")).toHaveText(
    "Good evening, Riley. Nothing is waiting on you.",
  );
  await expect(page.getByRole("img", { name: /^A drawing by/ })).toHaveCount(0);
  await expect(page.locator(".pf-home-base-drawing")).toHaveCount(0);
  measure("flip-real-calm", {
    top: shown,
    still: await still(page, path.join(PROOF, "flip-real-calm-dark-1280.png")),
  });
  expect(errors).toEqual([]);
  await context.close();
});

test("the keyboard path through the flipped top", async ({ browser }) => {
  const order: Record<string, string[]> = {};
  for (const state of ["full", "calm"] as const) {
    const { context, errors, page } = await open(browser, {
      drawing: Boolean(sampleDrawing()) && state === "calm",
      state,
    });
    await setNow(page, SAMPLE_NOW);
    await page
      .getByRole("button", { name: "Switch to light appearance" })
      .focus();
    const stops: string[] = [];
    for (let step = 0; step < 40; step += 1) {
      await page.keyboard.press("Tab");
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return null;
        if (el.getAttribute("data-testid") === "message-input")
          return "the bar";
        if (!el.closest("[data-testid='home-base']")) return "";
        return (
          el.getAttribute("aria-label") ??
          (el.textContent ?? "").replace(/\s+/g, " ").trim()
        );
      });
      if (stop === null || stop === "the bar") break;
      if (stop) stops.push(stop);
    }
    order[state] = stops;
    expect(stops.slice(0, 2)).toEqual([`${NAME}: ${SAMPLE_NOW}`, CHANGE]);
    expect(errors).toEqual([]);
    await context.close();
  }
  measure("flip-focus-order", order);
});
