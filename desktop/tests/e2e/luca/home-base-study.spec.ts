import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { type Browser, expect, type Page, test } from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";

/**
 * WP-64, Home as the home base: a design study under the `home-base` preview
 * override, fixture content only, proven with the shell's frame on. Stills
 * land in HOME_BASE_SHOTS, proof (hashes, measures, extra stills) in its
 * `proof` folder. With the override off Home must be the release's: run the
 * "override off" test once against a build of the release with
 * HOME_BASE_PHASE=base and HOME_BASE_COMMIT naming it (it records the base's
 * hashes, with that commit), then against this build, which compares, and
 * fails when the base is missing or was kept from another build. It also
 * proves what one build can: the override off draws what no override draws,
 * and All work is the same with it on. Since
 * WP-67 Now is the person's own, kept on this Mac: `open` types the sample's
 * Now in its place, as a person would.
 */

const SHOTS = process.env.HOME_BASE_SHOTS ?? "test-results/home-base-study";
const PROOF = path.join(SHOTS, "proof");
const BASE_PHASE = process.env.HOME_BASE_PHASE === "base";
const LUCA = "a".repeat(64);
const CLOCK = new Date("2026-11-28T19:30:00");
const SAMPLE_NOW = "Getting the beta ready to ship";

type Mode = "dark" | "light";
type HomeBase = "on" | "off" | "absent";

test.use({ trace: "off", video: "off" });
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

/** The release line the base is kept from (WP-70). */
const RELEASE = "df36e79d7";

async function open(
  browser: Browser,
  {
    frame = true,
    height,
    homeBase = "on",
    mode = "dark",
    now = SAMPLE_NOW,
    reducedMotion = "reduce",
    scale = 2,
    state = "full",
    width,
  }: {
    frame?: boolean;
    height: number;
    homeBase?: HomeBase;
    mode?: Mode;
    /** Typed into Now and kept, when the study is drawn. */
    now?: string | null;
    reducedMotion?: "reduce" | "no-preference";
    scale?: number;
    state?: "full" | "calm";
    width: number;
  },
) {
  const context = await browser.newContext({
    colorScheme: mode,
    deviceScaleFactor: scale,
    reducedMotion,
    viewport: { width, height },
  });
  await context.clock.install({ time: CLOCK });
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
  // After the bridge's own seed, so this one decides the frame, the study
  // and the palette.
  await page.addInitScript(
    ({ frame, homeBase, key, light, state }) => {
      let overrides: Record<string, boolean> = {};
      try {
        overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      } catch {
        overrides = {};
      }
      overrides["shell-frame"] = frame;
      if (homeBase === "absent") delete overrides["home-base"];
      else overrides["home-base"] = homeBase === "on";
      localStorage.setItem(key, JSON.stringify(overrides));
      localStorage.setItem("buzz-theme", light ? "paper" : "vitesse-black");
      localStorage.setItem("buzz-follow-system", "false");
      // The study's sample (src/features/dashboard/homeBaseFixture.ts): since
      // WP-66 the real page is the default, the sample drawn only on asking.
      (
        window as Window & { __BUZZ_E2E_HOME_BASE_STATE__?: string }
      ).__BUZZ_E2E_HOME_BASE_STATE__ = state;
    },
    {
      frame,
      homeBase,
      key: FEATURE_OVERRIDES_STORAGE_KEY,
      light: mode === "light",
      state,
    },
  );
  await expect(async () => {
    await page.goto("/#/dashboard");
    await expect(page.getByTestId("home-dashboard")).toBeVisible({
      timeout: 20_000,
    });
  }).toPass({ timeout: 60_000 });
  if (homeBase === "on" && !BASE_PHASE) {
    await expect(page.getByTestId("home-base")).toBeVisible();
    if (now) await keepNow(page, now);
  }
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  await waitForAnimations(page);
  return { context, errors, page };
}

/** Now, typed in its place and kept with Enter; then nothing focused and the
 *  pointer away. */
async function keepNow(page: Page, text: string) {
  const field = page.getByRole("textbox", {
    name: "What you’re doing now",
    exact: true,
  });
  await expect(async () => {
    await page.getByRole("button", { name: /^What you’re doing now/ }).click();
    await expect(field).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await field.fill(text);
  await field.press("Enter");
  await expect(field).toHaveCount(0);
  await page.evaluate(() =>
    (document.activeElement as HTMLElement | null)?.blur(),
  );
  await page.mouse.move(0, 0);
}

/** A still of the window; returns its path and hash. Stills compared across
 *  builds mask the rail's small moving marks, which never hold one frame. */
async function still(page: Page, file: string, { masked = false } = {}) {
  const mask = [];
  for (const canvas of masked ? await page.locator("canvas").all() : []) {
    const box = await canvas.boundingBox();
    if (box && box.width < 200 && box.height < 200) mask.push(canvas);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({
    animations: "disabled",
    caret: "hide",
    mask,
    path: file,
  });
  return { file, hash: sha(file) };
}

const FULL_WORDS = [
  "Saturday, November 28 · 41° and clear",
  "Now",
  "Getting the beta ready to ship",
  "Change",
  "Good evening, Riley. Two things are waiting on you. Your agents finished three while you were out.",
  "Two things are waiting on you. Your agents finished three while you were out.",
  "Waiting on you",
  "Luca",
  "May I connect the mnemos-engine-page repository?",
  "Allow",
  "Not now",
  "Vektor",
  "Which of the two headlines for the landing page?",
  "Answer",
  "Where you left off",
  "luca-agent-network-v1",
  "The memory link fix",
  "40 min ago",
  "mnemos-engine-page",
  "The engine page",
  "Yesterday",
  "Ghost app",
  "Set up, ready when you are",
  "Nov 21",
  "Earlier",
  "since 2:10 pm",
  "Anima",
  "wrote two journal pages.",
  "Read",
  "finished “Compare the three pricing pages” and left a summary.",
  "Open",
  "kept up with Claude Code in luca-agent-network-v1: nine fixes landed.",
  "In motion",
  "Mapping the app",
  "12 min",
  "Stop",
  "Parked",
  "Weather on Home?",
  "Check the domain renewal",
  "On this Mac: Claude Code, Codex",
];

/** What the study draws, measured: the column, the time column, each
 *  label's room above its rows, the headline and the standfirst, the inks,
 *  and what shows above the bar (the fold). */
async function layout(page: Page) {
  return page.evaluate(() => {
    const study = document.querySelector<HTMLElement>(
      "[data-testid='home-base']",
    );
    if (!study) throw new Error("The study is not drawn.");
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x * 10) / 10,
        y: Math.round(r.y * 10) / 10,
        w: Math.round(r.width * 10) / 10,
        h: Math.round(r.height * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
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
    const ground = getComputedStyle(
      document.querySelector(".pf-dashboard") as Element,
    ).backgroundColor;
    const colour = (selector: string) => {
      const el = study.querySelector(selector);
      return el ? getComputedStyle(el).color : "";
    };
    const headline = study.querySelector(".pf-home-base-now") as HTMLElement;
    const change = study.querySelector(
      ".pf-home-base-headline > .pf-home-base-quiet",
    ) as HTMLElement;
    const standfirst = study.querySelector(".pf-home-base-read") as HTMLElement;
    const inks = {
      ground,
      main: colour(".pf-home-base-lead"),
      second: colour(".pf-home-base-read"),
      faint: colour(".pf-home-base-label"),
      blue: colour(".pf-home-action-button"),
    };
    const sections = [...study.querySelectorAll("section")].map((section) => {
      const label = section.querySelector("h2") as HTMLElement;
      const firstWords = section.querySelector(".pf-home-base-words");
      const firstRow = section.querySelector("li");
      return {
        label: label.textContent,
        labelBox: box(label),
        firstRowTop: firstRow ? box(firstRow).y : null,
        roomUnderLabel: firstRow
          ? Math.round((box(firstRow).y - box(label).bottom) * 10) / 10
          : null,
        wordsX: firstWords ? box(firstWords).x : null,
        rows: [...section.querySelectorAll("li")].map((li) => box(li).h),
        timeRights: [...section.querySelectorAll(".pf-home-base-time")].map(
          (el) => box(el).right,
        ),
      };
    });
    // The fold: where the bar begins, or the scrolling column ends.
    const scroller = study.closest(".pf-home-scroll") as HTMLElement;
    const barTop =
      document.querySelector(".pf-home-dock")?.getBoundingClientRect().top ??
      Number.POSITIVE_INFINITY;
    const fold =
      Math.round(
        Math.min(barTop, scroller.getBoundingClientRect().bottom) * 10,
      ) / 10;
    const top = scroller.getBoundingClientRect().top;
    const shown = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.top >= top - 0.5 && r.bottom <= fold + 0.5;
    };
    // A row by its name (what a screen reader says), a label by its words.
    const named = (el: Element) => {
      const open = el.querySelector(".pf-home-base-open");
      return (
        open?.getAttribute("aria-label") ??
        (open ?? el).textContent ??
        ""
      )
        .replace(/\s+/g, " ")
        .trim();
    };
    const away = [...study.querySelectorAll("section")].find((section) =>
      section.querySelector("h2")?.textContent?.startsWith("While"),
    );
    const mac = study.querySelector(".pf-home-base-mac") as HTMLElement;
    const above = {
      fold,
      barTop: Math.round(barTop * 10) / 10,
      // Every label and row wholly above the fold, top to bottom.
      shown: [...study.querySelectorAll("h2, li, .pf-home-base-mac")]
        .filter(shown)
        .map(named),
      awayLabel: away ? box(away.querySelector("h2") as Element) : null,
      awayFirstRow: away?.querySelector("li")
        ? box(away.querySelector("li") as Element)
        : null,
      // From the last line of the column to the bar.
      endToBar:
        Math.round((fold - mac.getBoundingClientRect().bottom) * 10) / 10,
    };
    const times = [
      ...study.querySelectorAll<HTMLElement>(".pf-home-base-time"),
    ].map((el) => ({ text: el.textContent, ...box(el) }));
    // A text's baseline: its first glyph run's box, split by the font's own
    // ascent and descent.
    const baselineOf = (el: Element) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !node.textContent?.trim()) node = walker.nextNode();
      const parent = node?.parentElement;
      const context = document.createElement("canvas").getContext("2d");
      if (!node || !parent || !context) return null;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getClientRects()[0];
      const style = getComputedStyle(parent);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const metrics = context.measureText(node.textContent ?? "");
      const ascent = metrics.fontBoundingBoxAscent;
      const descent = metrics.fontBoundingBoxDescent;
      return rect
        ? rect.top + (rect.height * ascent) / (ascent + descent)
        : null;
    };
    // How far apart the baselines of what reads in one line lie, in px.
    const spread = (parts: Element[]) => {
      const lines = parts
        .map(baselineOf)
        .filter((value): value is number => value !== null);
      return Math.round((Math.max(...lines) - Math.min(...lines)) * 100) / 100;
    };
    const baselines = {
      now: spread([headline.querySelector("span") ?? headline, change]),
      rows: [...study.querySelectorAll("li")].map((row) =>
        spread([
          ...row.querySelectorAll(
            ".pf-home-base-words, .pf-home-base-pickup, .pf-home-base-time, .pf-home-base-actions > button",
          ),
        ]),
      ),
    };
    return {
      study: box(study),
      headline: {
        ...box(headline),
        size: getComputedStyle(headline).fontSize,
      },
      standfirst: {
        ...box(standfirst),
        size: getComputedStyle(standfirst).fontSize,
      },
      rowWordsSize: getComputedStyle(
        study.querySelector(".pf-home-base-open") as Element,
      ).fontSize,
      sections,
      times,
      baselines,
      above,
      inks,
      contrast: {
        main: ratio(inks.main, ground),
        second: ratio(inks.second, ground),
        faint: ratio(inks.faint, ground),
        blue: inks.blue ? ratio(inks.blue, ground) : null,
      },
      overflowX: document.documentElement.scrollWidth > innerWidth,
      moving: study.getAnimations({ subtree: true }).length,
    };
  });
}

/** Each row's face: what draws it and, for an agent, the key its mark is
 *  given; and how many agent marks the rest of the window draws. */
function faces(page: Page) {
  return page.evaluate(() => {
    const study = document.querySelector(
      "[data-testid='home-base']",
    ) as HTMLElement;
    return {
      robots: document.querySelectorAll("svg[data-agent-mark]").length,
      railMarks: [
        ...document.querySelectorAll("canvas[data-agent-dendrite]"),
      ].filter((canvas) => !study.contains(canvas)).length,
      rows: [...study.querySelectorAll("li")].map((li) => {
        const face = li.querySelector<HTMLElement>(".pf-home-base-face");
        const words =
          li.querySelector(".pf-home-base-lead") ??
          li.querySelector(".pf-home-base-words");
        return {
          row: words?.textContent?.trim() ?? "",
          face: face?.dataset.face ?? "none",
          drawnBy: face?.querySelector("canvas[data-agent-dendrite]")
            ? "AgentDendrite"
            : face?.querySelector("[data-harness]")
              ? "HarnessFace"
              : "none",
          key: face?.dataset.agentKey ?? null,
        };
      }),
    };
  });
}

test("override off: Home is the base build's", async ({ browser }) => {
  const views: {
    name: string;
    frame: boolean;
    homeBase: HomeBase;
    tab?: string;
    against: string;
  }[] = [
    { name: "frame", frame: true, homeBase: "absent", against: "frame" },
    { name: "classic", frame: false, homeBase: "absent", against: "classic" },
    {
      name: "frame-all-work",
      frame: true,
      homeBase: "absent",
      tab: "All work",
      against: "frame-all-work",
    },
    ...(BASE_PHASE
      ? []
      : [
          {
            name: "frame-off",
            frame: true,
            homeBase: "off" as const,
            against: "frame",
          },
          {
            name: "frame-all-work-on",
            frame: true,
            homeBase: "on" as const,
            tab: "All work",
            against: "frame-all-work",
          },
        ]),
  ];
  const baseFile = path.join(PROOF, "override-off-base.json");
  // The base names the commit of the build that served it (its runner gives
  // it in HOME_BASE_COMMIT); one kept from any build but the release, or
  // none at all, fails here rather than passing unseen (WP-70).
  const commit = process.env.HOME_BASE_COMMIT ?? "";
  if (BASE_PHASE && !/^[0-9a-f]{7,40}$/.test(commit))
    throw new Error(
      "A base run names the commit of the build it is served from in HOME_BASE_COMMIT.",
    );
  let base: Record<string, string> = {};
  if (!BASE_PHASE) {
    if (!existsSync(baseFile))
      throw new Error(`No base at ${baseFile}: keep it first from ${RELEASE}.`);
    const kept = JSON.parse(readFileSync(baseFile, "utf8")) as {
      commit?: string;
      value?: Record<string, string>;
    };
    const from = kept.commit ?? "";
    if (
      from.length < 7 ||
      !(from.startsWith(RELEASE) || RELEASE.startsWith(from))
    )
      throw new Error(
        `${baseFile} was kept from ${from || "a build it does not name"}, not ${RELEASE}.`,
      );
    base = kept.value ?? {};
  }
  const ours: Record<string, string> = {};
  for (const view of views) {
    const { context, errors, page } = await open(browser, {
      frame: view.frame,
      height: 800,
      homeBase: view.homeBase,
      now: null,
      width: 1280,
    });
    if (view.homeBase !== "on") {
      // Today's Overview, not the study.
      await expect(page.getByTestId("home-base")).toHaveCount(0);
      if (!view.tab)
        await expect(page.getByText("Start with Luca.")).toBeVisible();
    }
    if (view.tab) {
      await page
        .getByRole("navigation", { name: "Home sections" })
        .getByRole("button", { name: view.tab, exact: true })
        .click();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      await waitForAnimations(page);
    }
    const shot = await still(
      page,
      path.join(
        PROOF,
        `override-off-${view.name}-${BASE_PHASE ? "base" : "ours"}.png`,
      ),
      { masked: true },
    );
    expect(errors).toEqual([]);
    await context.close();
    ours[view.name] = shot.hash;
  }
  if (BASE_PHASE) {
    measure("override-off-base", { commit, value: ours });
    return;
  }
  // In this build: the override off draws what no override draws, and the
  // study leaves All work as it is.
  expect(ours["frame-off"]).toBe(ours.frame);
  expect(ours["frame-all-work-on"]).toBe(ours["frame-all-work"]);
  // Against the release's build: every view has its base.
  const result = Object.fromEntries(
    views.map((view) => [
      view.name,
      { ours: ours[view.name], base: base[view.against] ?? null },
    ]),
  );
  measure("override-off", result);
  for (const [name, pair] of Object.entries(result)) {
    expect(pair.base, `${name} was kept from the release`).toBeTruthy();
    expect(pair.ours, name).toBe(pair.base);
  }
});

test.describe("the study", () => {
  test.skip(BASE_PHASE, "Only the override-off test runs on the base build.");

  test("the full day, in the shipped theme at 1280", async ({ browser }) => {
    const { context, errors, page } = await open(browser, {
      height: 800,
      width: 1280,
    });
    const study = page.getByTestId("home-base");
    for (const words of FULL_WORDS)
      await expect(
        study.getByText(words, { exact: true }).first(),
        words,
      ).toBeVisible();
    await expect(
      study.getByRole("heading", {
        name: "While you were away since 2:10 pm",
        exact: true,
      }),
    ).toBeVisible();
    // The bar keeps its place; only its words change.
    await expect(
      page.getByTestId("message-input").locator("[data-placeholder]"),
    ).toHaveAttribute("data-placeholder", "Park a thought, or ask Luca…");
    // The frame stays: title, the three tabs, the two icons.
    const sections = page.getByRole("navigation", { name: "Home sections" });
    for (const name of ["Overview", "All work", "Usage"])
      await expect(sections.getByRole("button", { name })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Refresh recorded work" }),
    ).toBeVisible();
    // Today's Overview is gone under the study.
    await expect(page.getByText("Start with Luca.")).toHaveCount(0);
    await expect(page.locator(".pf-home-harnesses")).toHaveCount(0);
    const shot = await still(page, path.join(SHOTS, "full-dark-1280.png"));
    const measured = await layout(page);
    const marks = await faces(page);
    measure("full-dark-1280", { shot, measured, marks });
    expect(measured.overflowX).toBe(false);
    expect(measured.moving).toBe(0);
    expect(measured.study.w).toBeLessThanOrEqual(720);
    // Each agent wears its own mark, as the rail draws it, on Waiting on you,
    // Where you left off and In motion; the sentences of While you were away
    // and the parked thoughts wear none. The generic agent mark is nowhere.
    expect(marks.robots).toBe(0);
    expect(marks.rows.map((row) => [row.row, row.face, row.drawnBy])).toEqual([
      ["Luca", "luca", "AgentDendrite"],
      ["Vektor", "agent", "AgentDendrite"],
      ["luca-agent-network-v1", "app", "HarnessFace"],
      ["mnemos-engine-page", "app", "HarnessFace"],
      ["Ghost app", "luca", "AgentDendrite"],
      ["Anima", "none", "none"],
      ["Vektor", "none", "none"],
      ["Luca", "none", "none"],
      ["Mapping the app", "app", "HarnessFace"],
      ["Weather on Home?", "none", "none"],
      ["Check the domain renewal", "none", "none"],
    ]);
    // The rail draws its Luca the same way, and Luca's rows are given the key
    // the rail gives it: the app's own key for Luca (the test app's Luca is
    // LUCA). Vektor wears his own.
    expect(marks.railMarks).toBeGreaterThanOrEqual(1);
    const keysOf = (match: (row: (typeof marks.rows)[number]) => boolean) =>
      new Set(marks.rows.filter(match).map((row) => row.key));
    const luca = keysOf((row) => row.face === "luca");
    const vektor = keysOf((row) => row.face === "agent");
    expect([...luca]).toEqual([LUCA]);
    expect(vektor.size).toBe(1);
    expect(vektor.has(LUCA)).toBe(false);
    // The fold: "While you were away" and its first row whole above the bar.
    expect(measured.above.awayLabel?.bottom).toBeLessThanOrEqual(
      measured.above.fold,
    );
    expect(measured.above.awayFirstRow?.bottom).toBeLessThanOrEqual(
      measured.above.fold,
    );
    // Times line up on one right edge, in tabular figures.
    const leftOff = measured.sections.find(
      (section) => section.label === "Where you left off",
    );
    expect(leftOff?.timeRights).toHaveLength(3);
    expect(new Set(leftOff?.timeRights).size).toBe(1);
    expect(
      await page
        .locator(".pf-home-base-time")
        .first()
        .evaluate((el) => getComputedStyle(el).fontVariantNumeric),
    ).toContain("tabular-nums");
    // What reads in one line sits on one baseline: a row's words, its time,
    // its answers; the headline and "Change".
    for (const value of [measured.baselines.now, ...measured.baselines.rows])
      expect(value).toBeLessThanOrEqual(0.5);
    // Now is the largest voice (WP-67); the standfirst speaks at a row's
    // size.
    expect(Number.parseFloat(measured.headline.size)).toBeGreaterThan(
      Number.parseFloat(measured.standfirst.size),
    );
    expect(measured.standfirst.size).toBe(measured.rowWordsSize);
    expect(errors).toEqual([]);

    // The lower half, scrolled, for review.
    await page.locator(".pf-home-scroll").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(200);
    await still(page, path.join(PROOF, "full-dark-1280-lower.png"));
    await context.close();
  });

  test("the calm day", async ({ browser }) => {
    const { context, errors, page } = await open(browser, {
      height: 800,
      state: "calm",
      width: 1280,
    });
    const study = page.getByTestId("home-base");
    await expect(study).toHaveAttribute("data-state", "calm");
    await expect(
      study.getByText(
        "Nothing is waiting, and nothing moved while you were out.",
        { exact: true },
      ),
    ).toBeVisible();
    // Only "Where you left off": no empty section, no zero.
    await expect(study.locator("section")).toHaveCount(1);
    await expect(
      study.getByRole("heading", { name: "Where you left off" }),
    ).toBeVisible();
    for (const absent of [
      "Waiting on you",
      "While you were away",
      "In motion",
      "Parked",
    ])
      await expect(study.getByRole("heading", { name: absent })).toHaveCount(0);
    await expect(study).not.toContainText(/\b0\b/);
    await expect(
      study.getByText("On this Mac: Claude Code, Codex", { exact: true }),
    ).toBeVisible();
    const shot = await still(page, path.join(SHOTS, "calm-dark-1280.png"));
    const marks = await faces(page);
    measure("calm-dark-1280", { shot, measured: await layout(page), marks });
    expect(marks.robots).toBe(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  test("the full day in daylight, and at 900", async ({ browser }) => {
    const light = await open(browser, {
      height: 800,
      mode: "light",
      width: 1280,
    });
    await expect(light.page.locator("html")).not.toHaveClass(/\bdark\b/);
    const lightShot = await still(
      light.page,
      path.join(SHOTS, "full-light-1280.png"),
    );
    const lightMeasured = await layout(light.page);
    const lightMarks = await faces(light.page);
    measure("full-light-1280", {
      shot: lightShot,
      measured: lightMeasured,
      marks: lightMarks,
    });
    expect(lightMeasured.overflowX).toBe(false);
    expect(lightMarks.robots).toBe(0);
    expect(light.errors).toEqual([]);
    await light.context.close();

    const narrow = await open(browser, { height: 700, width: 900 });
    const narrowShot = await still(
      narrow.page,
      path.join(SHOTS, "full-dark-900.png"),
    );
    const narrowMeasured = await layout(narrow.page);
    measure("full-dark-900", { shot: narrowShot, measured: narrowMeasured });
    expect(narrowMeasured.overflowX).toBe(false);
    const narrowLeftOff = narrowMeasured.sections.find(
      (section) => section.label === "Where you left off",
    );
    expect(narrowLeftOff?.timeRights).toHaveLength(3);
    expect(new Set(narrowLeftOff?.timeRights).size).toBe(1);
    await narrow.page.locator(".pf-home-scroll").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await narrow.page.waitForTimeout(200);
    await still(narrow.page, path.join(PROOF, "full-dark-900-lower.png"));
    expect(narrow.errors).toEqual([]);
    await narrow.context.close();
  });

  test("the rows, at 3x", async ({ browser }) => {
    const { context, errors, page } = await open(browser, {
      height: 800,
      scale: 3,
      width: 1280,
    });
    const clip = await page.evaluate(() => {
      const sections = [
        ...document.querySelectorAll<HTMLElement>(
          "[data-testid='home-base'] section",
        ),
      ];
      const waiting = sections.find((s) =>
        s.querySelector("h2")?.textContent?.startsWith("Waiting"),
      );
      const leftOff = sections.find((s) =>
        s.querySelector("h2")?.textContent?.startsWith("Where"),
      );
      if (!waiting || !leftOff) throw new Error("Sections missing.");
      const top = waiting.getBoundingClientRect();
      const rows = leftOff.querySelectorAll("li");
      // Ends inside the third row's own padding, above its words.
      const end = rows[1].getBoundingClientRect();
      const x = top.x - 24;
      return {
        x,
        y: top.y - 18,
        width: top.width + 48,
        height: end.bottom + 4 - (top.y - 18),
      };
    });
    mkdirSync(SHOTS, { recursive: true });
    const file = path.join(SHOTS, "rows-3x.png");
    await page.screenshot({
      animations: "disabled",
      caret: "hide",
      clip,
      path: file,
    });
    measure("rows-3x", { file, hash: sha(file), clip });
    expect(errors).toEqual([]);
    await context.close();
  });

  test("keyboard: every row in order, each with a ring and a name", async ({
    browser,
  }) => {
    const { context, errors, page } = await open(browser, {
      height: 800,
      width: 1280,
    });
    // Start from the frame's last control before the study: the theme icon.
    await page
      .getByRole("button", { name: "Switch to light appearance" })
      .focus();
    const order: {
      name: string;
      ring: string;
      inStudy: boolean;
      pickUp?: string;
    }[] = [];
    for (let step = 0; step < 40; step += 1) {
      await page.keyboard.press("Tab");
      const seen = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return null;
        const style = getComputedStyle(el);
        const name =
          el.getAttribute("aria-label") ??
          (el.getAttribute("data-testid") === "message-input"
            ? "the bar"
            : (el.innerText ?? "").replace(/\s+/g, " ").trim());
        const pickUp = el.querySelector(".pf-home-base-pickup");
        return {
          name,
          ring: `${style.outlineStyle} ${style.outlineWidth}`,
          inStudy: Boolean(el.closest("[data-testid='home-base']")),
          pickUp: pickUp ? getComputedStyle(pickUp).visibility : undefined,
        };
      });
      if (!seen) break;
      order.push(seen);
      if (seen.name === "the bar") break;
    }
    // A still with a row focused: its ring and its "Pick up".
    await page.getByRole("button", { name: /^Pick up luca-agent/ }).focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await still(page, path.join(PROOF, "focus-left-off-row.png"));
    measure("focus-order", order);
    const study = order.filter((item) => item.inStudy);
    expect(study.map((item) => item.name)).toEqual([
      "What you’re doing now: Getting the beta ready to ship",
      "Change what you’re doing now",
      "Luca: May I connect the mnemos-engine-page repository?",
      "Allow Luca to connect the mnemos-engine-page repository",
      "Not now: Luca asked to connect the mnemos-engine-page repository",
      "Vektor: Which of the two headlines for the landing page?",
      "Answer Vektor: which of the two headlines for the landing page",
      "Pick up luca-agent-network-v1, The memory link fix, in Claude Code, 40 min ago",
      "Pick up mnemos-engine-page, The engine page, in Codex, Yesterday",
      "Pick up Ghost app, Set up, ready when you are, in Luca, Nov 21",
      "Earlier places you left off",
      "Anima wrote two journal pages.",
      "Read Anima’s two journal pages",
      "Vektor finished “Compare the three pricing pages” and left a summary.",
      "Open Vektor’s summary of “Compare the three pricing pages”",
      "Luca kept up with Claude Code in luca-agent-network-v1: nine fixes landed.",
      "Mapping the app, in Claude Code, 12 min",
      "Stop Mapping the app in Claude Code",
      "Weather on Home?",
      "Check the domain renewal",
    ]);
    for (const item of study)
      expect(item.ring, item.name).not.toMatch(/^none|\s0px$/);
    for (const item of study.filter((entry) => entry.pickUp))
      expect(item.pickUp, item.name).toBe("visible");
    expect(order.at(-1)?.name).toBe("the bar");
    expect(errors).toEqual([]);
    await context.close();
  });

  test("Reduce Motion holds it all still; with motion only the marks live", async ({
    browser,
  }) => {
    // Under Reduce Motion: the column three seconds apart is the same to the
    // pixel, marks and all, and nothing in it animates.
    const reduce = await open(browser, { height: 800, width: 1280 });
    const column = reduce.page.getByTestId("home-base");
    const first = path.join(PROOF, "motion-reduce-0s.png");
    const later = path.join(PROOF, "motion-reduce-3s.png");
    const reduceMasked = path.join(PROOF, "motion-reduce-masked.png");
    await column.screenshot({ path: first });
    await reduce.page.clock.runFor(3000);
    await column.screenshot({ path: later });
    await column.screenshot({
      mask: [column.locator("canvas")],
      path: reduceMasked,
    });
    expect(
      await column.evaluate((el) => el.getAnimations({ subtree: true }).length),
    ).toBe(0);
    expect(reduce.errors).toEqual([]);
    await reduce.context.close();

    // With motion allowed: the same column but for the agents' marks, which
    // live as the rail's do.
    const live = await open(browser, {
      height: 800,
      reducedMotion: "no-preference",
      width: 1280,
    });
    const liveColumn = live.page.getByTestId("home-base");
    const liveMasked = path.join(PROOF, "motion-live-masked.png");
    await liveColumn.screenshot({
      mask: [liveColumn.locator("canvas")],
      path: liveMasked,
    });
    expect(
      await liveColumn.evaluate(
        (el) => el.getAnimations({ subtree: true }).length,
      ),
    ).toBe(0);
    expect(live.errors).toEqual([]);
    await live.context.close();

    measure("reduced-motion", {
      reduceAt0s: sha(first),
      reduceAt3s: sha(later),
      reduceMarksMasked: sha(reduceMasked),
      liveMarksMasked: sha(liveMasked),
    });
    expect(sha(later)).toBe(sha(first));
    expect(sha(liveMasked)).toBe(sha(reduceMasked));
  });

  test("the whole column at once, dark and light", async ({ browser }) => {
    for (const mode of ["dark", "light"] as const) {
      const { context, errors, page } = await open(browser, {
        height: 800,
        mode,
        width: 1280,
      });
      // As tall as the column needs: the window grows by what was hidden.
      const scroller = page.locator(".pf-home-scroll");
      const hidden = await scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight,
      );
      const height = 800 + Math.ceil(hidden);
      await page.setViewportSize({ width: 1280, height });
      await page.waitForTimeout(300);
      await waitForAnimations(page);
      expect(
        await scroller.evaluate((el) => el.scrollHeight - el.clientHeight),
      ).toBeLessThanOrEqual(0);
      const shot = await still(page, path.join(SHOTS, `full-${mode}-tall.png`));
      const measured = await layout(page);
      measure(`full-${mode}-tall`, { shot, height, measured });
      expect(measured.overflowX).toBe(false);
      expect(errors).toEqual([]);
      await context.close();
    }
  });
});
