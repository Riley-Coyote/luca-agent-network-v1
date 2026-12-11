import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import {
  chromium,
  expect,
  type Frame,
  type Page,
  type Request,
  test,
} from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";
import {
  HERON_HELLO,
  heronNotebook,
  heronRecalls,
} from "./mnemos-mind-fixture";

/**
 * WP-50, The mind (polyphonic-beta14-finish.md): Mnemos's own picture of a
 * mind, copied unchanged into the app's files and drawn in a frame fed only
 * from what the place holds. Heron is made up; its engine is played by this
 * spec, in the page. The picture needs a graphics card: the runs that look
 * at it use Playwright's full Chromium, headless, on the Mac's own GPU
 * through Metal (WP-50, Decided 9); the default headless shell draws in
 * software, which is the engine's own refusal (Decided 6).
 */

const SHOTS = process.env.WP50_SHOTS ?? "test-results/wp50";
const SHOTS51 = process.env.WP51_SHOTS ?? "test-results/wp51";
const LUCA = "a".repeat(64);
type Mode = "dark" | "light";

const GPU = {
  channel: "chromium",
  launchOptions: {
    args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"],
  },
} as const;

test.use({
  ...GPU,
  deviceScaleFactor: 2,
  trace: "off",
  video: "off",
  viewport: { width: 1440, height: 900 },
});
test.describe.configure({ timeout: 180_000 });

type Probe = {
  calls: { cmd: string; part?: string; since?: string }[];
  pulses: number;
};

function measure(key: string, value: unknown) {
  mkdirSync(`${SHOTS}/measures`, { recursive: true });
  writeFileSync(
    `${SHOTS}/measures/${key}.json`,
    JSON.stringify(value, null, 2),
  );
}

async function boot(
  page: Page,
  {
    hash = "/mnemos?room=mind",
    mode = "dark",
    count = 360,
    older = false,
    recalls = false,
    second = false,
  }: {
    hash?: string;
    mode?: Mode;
    count?: number;
    older?: boolean;
    /** The engine's log of recall, with times several came back together. */
    recalls?: boolean;
    /** A second mind on this Mac, Egret, to switch to. */
    second?: boolean;
  } = {},
) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.addInitScript(
    ({ luca, notebook, hello, older, second }) => {
      // The app's window only: the mind's own frame is the page's, not ours.
      if (window !== window.top) return;
      type Call = (
        cmd: string,
        args?: Record<string, unknown>,
        opts?: unknown,
      ) => Promise<unknown>;
      const win = window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: Call };
        mindProbe: Probe;
        /** Something comes to the mind: these memories, recalled. */
        mindRecall: (ids: string[]) => void;
      };
      const bridge = win.__TAURI_INTERNALS__ ?? {};
      win.__TAURI_INTERNALS__ = bridge;
      const probe: Probe = { calls: [], pulses: 0 };
      win.mindProbe = probe;
      const events: {
        key: string;
        kind: string;
        at: string;
        ids: string[];
      }[] = [];
      win.mindRecall = (ids) =>
        events.push({
          key: `ev${events.length + 1}`,
          kind: "recall",
          at: new Date().toISOString(),
          ids,
        });
      const ids = new Set(notebook.memories.map((m) => m.id));
      const fail = (code: string) => Promise.reject(code);
      let open = false;
      const summary = () => ({
        missing: false,
        counts: {
          memories: notebook.memories.length,
          shared: 0,
          beliefs: 0,
          questions: 0,
          answered: 0,
          journal: notebook.life.journal.length,
          notes: 0,
          replies: 0,
          hours: notebook.life.hours.length,
          made: notebook.life.studio.length,
          carrying: 0,
        },
        unread: 0,
        waiting: 0,
        change_token: "ht1",
      });
      const place = async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === "mnemos_place_minds")
          return {
            mnemosReady: true,
            minds: [
              {
                id: "heron",
                name: "Heron",
                memories: notebook.memories.length,
                newest: new Date().toISOString(),
                linked: [{ pubkey: luca, name: "Luca" }],
              },
              ...(second
                ? [
                    {
                      id: "egret",
                      name: "Egret",
                      memories: notebook.memories.length,
                      newest: new Date().toISOString(),
                      linked: [],
                    },
                  ]
                : []),
            ],
            withoutMemory: [],
          };
        if (cmd === "open_mnemos_mind") {
          open = true;
          return true;
        }
        if (cmd === "close_mnemos_place") {
          open = false;
          return null;
        }
        if (cmd === "mnemos_place_shown") return null;
        if (cmd === "mnemos_place_hello") return older ? null : hello;
        if (cmd === "mnemos_place_item") return ids.has(String(args.id));
        if (cmd === "mnemos_place_picture") return fail("unknown_item");
        if (cmd === "mnemos_view_status")
          return {
            grant: null,
            scope: null,
            readerReady: false,
            linked: false,
            mnemosReady: true,
          };
        if (cmd === "read_mnemos_place") {
          if (!open) return fail("not_open");
          const request = args.request as Record<string, unknown>;
          if (older) {
            if (request.command === "memories")
              return {
                kind: "memories",
                memories: [],
                counts: { active: 0, dormant: 0, archived: 0 },
              };
            if (request.command === "journal")
              return { kind: "journal", entries: [] };
            if (request.command === "notes")
              return { kind: "notes", notes: [] };
            return fail("invalid_request");
          }
          if (request.command === "summary")
            return { kind: "summary", summary: summary() };
          if (request.command === "notebook" && request.part === "life")
            return {
              kind: "notebook",
              part: "life",
              document: notebook.life,
              page: null,
              pictures: [],
            };
          if (request.command === "notebook" && request.part === "memories") {
            const offset = Number(request.offset ?? 0);
            const limit = Number(request.limit ?? notebook.memories.length);
            const slice = notebook.memories.slice(offset, offset + limit);
            const end = offset + slice.length;
            return {
              kind: "notebook",
              part: "memories",
              document: {
                version: notebook.version,
                made: new Date().toISOString(),
                memories: slice,
                ...(offset === 0 ? { recalled: notebook.recalled } : {}),
              },
              page: {
                offset,
                limit,
                total: notebook.memories.length,
                next: end < notebook.memories.length ? end : null,
              },
              pictures: [],
            };
          }
          if (request.command === "notebook" && request.part === "pulse") {
            probe.pulses += 1;
            const since =
              typeof request.since === "string"
                ? Date.parse(request.since)
                : Date.now() - 60_000;
            return {
              kind: "notebook",
              part: "pulse",
              document: {
                now: new Date().toISOString(),
                events: events.filter((e) => Date.parse(e.at) >= since),
              },
              page: null,
              pictures: [],
            };
          }
          return fail("invalid_request");
        }
        return fail(`unexpected ${cmd}`);
      };
      let delegate: Call | undefined;
      Object.defineProperty(bridge, "invoke", {
        configurable: true,
        set(next: Call) {
          delegate = next;
        },
        get:
          () =>
          async (
            cmd: string,
            args?: Record<string, unknown>,
            opts?: unknown,
          ) => {
            if (!cmd.includes("mnemos")) return delegate?.(cmd, args, opts);
            const request = args?.request as
              | { part?: string; since?: string }
              | undefined;
            probe.calls.push({
              cmd,
              part: request?.part,
              since: request?.since,
            });
            return place(cmd, args);
          },
      });
    },
    {
      luca: LUCA,
      notebook: (() => {
        const made = heronNotebook(Date.now(), count);
        if (recalls) made.recalled = heronRecalls(Date.now());
        return made;
      })(),
      hello: HERON_HELLO,
      older,
      second,
    },
  );
  await installMockBridge(page, {
    managedAgents: [
      {
        channelNames: ["agents"],
        name: "Luca",
        pubkey: LUCA,
        personaId: "builtin:fizz",
        status: "running",
        backend: { type: "local" },
      },
    ],
  });
  await page.addInitScript(
    ({ key, light }) => {
      if (window !== window.top) return;
      let overrides: Record<string, boolean> = {};
      try {
        overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
      } catch {
        overrides = {};
      }
      overrides["shell-frame"] = true;
      localStorage.setItem(key, JSON.stringify(overrides));
      if (light) {
        localStorage.setItem("buzz-theme", "paper");
        localStorage.setItem("buzz-follow-system", "false");
      }
    },
    { key: FEATURE_OVERRIDES_STORAGE_KEY, light: mode === "light" },
  );
  await expect(async () => {
    await page.goto(`/#${hash}`);
    await expect(page.getByTestId("app-sidebar").first()).toBeVisible({
      timeout: 20_000,
    });
  }).toPass({ timeout: 60_000 });
  return errors;
}

/** Every request the mind's frame makes, as the browser saw them. */
function watchFrameRequests(page: Page) {
  const seen: { url: string; type: string; from: string }[] = [];
  page.on("request", (request: Request) => {
    const from = request.frame()?.url() ?? "";
    if (
      !from.includes("/mnemos-mind/") &&
      !request.url().includes("/mnemos-mind/")
    )
      return;
    seen.push({
      url: new URL(request.url()).pathname,
      type: request.resourceType(),
      from: from.includes("/mnemos-mind/") ? "frame" : "app",
    });
  });
  return seen;
}

const mindFrame = (page: Page): Frame | null =>
  page.frames().find((f) => f.url().includes("/mnemos-mind/mind/")) ?? null;

async function drawn(page: Page) {
  await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
    "data-drawn",
    "",
    { timeout: 120_000 },
  );
  const frame = mindFrame(page);
  if (!frame) throw new Error("no frame");
  return frame;
}

async function shot(page: Page, name: string) {
  await waitForAnimations(page);
  await page.waitForTimeout(400);
  mkdirSync(SHOTS, { recursive: true });
  const path = `${SHOTS}/${name}.png`;
  await page.screenshot({ path });
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const probeOf = (page: Page) =>
  page.evaluate(() => (window as unknown as { mindProbe: Probe }).mindProbe);

/** The frame's own reading: its renderer, its count line, what it drew. */
const frameFacts = (frame: Frame) =>
  frame.evaluate(() => {
    const c = document.getElementById("mind") as HTMLCanvasElement | null;
    const gl = c?.getContext("webgl2");
    const e = gl?.getExtension("WEBGL_debug_renderer_info");
    const api = (window as unknown as { __mind?: Record<string, unknown> })
      .__mind;
    return {
      renderer: gl
        ? String(gl.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
        : "none",
      counts: document.getElementById("who-sub")?.textContent?.trim() ?? "",
      cells: Number(api?.N ?? 0),
      selected: Number(api?.selected ?? -1),
      // Everything the frame shows besides the picture, by what it is.
      shown: [...document.querySelectorAll("body *")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return (
            r.width > 0 &&
            r.height > 0 &&
            s.visibility !== "hidden" &&
            s.display !== "none" &&
            el.closest("#room") === null &&
            (el.textContent ?? "").trim() !== "" &&
            el.children.length === 0
          );
        })
        .map((el) => `${el.id || el.className}: ${el.textContent?.trim()}`),
    };
  });

/** The head's sentence for The mind at rest (WP-87a, Decided 3), from the
 *  place's own reach (the rail's Memories number) and the page's line. */
async function restSentence(page: Page, counts: string) {
  const label =
    (await page
      .locator('[data-shell-rail] button[title="Memories"]')
      .first()
      .getAttribute("aria-label")) ?? "";
  const reach = Number(label.replace(/[^\d]/g, ""));
  const [first, ...rest] = counts.split(" · ");
  const awake = first.match(/^([\d,]+) memor/)?.[1] ?? "";
  const words = `${reach.toLocaleString("en-US")} ${reach === 1 ? "memory" : "memories"}`;
  const lead =
    Number(awake.replace(/,/g, "")) === reach
      ? words
      : `${words}, ${awake} awake`;
  return [lead, ...rest].join(" · ");
}

/** How the picture sits in the pane (WP-87a, Decided 1 and 2). */
const fills = (page: Page) =>
  page.evaluate(() => {
    const r = (sel: string) =>
      (document.querySelector(sel) as Element).getBoundingClientRect();
    const pane = document.querySelector(
      "[data-testid='mnemos-place']",
    ) as HTMLElement;
    const p = pane.getBoundingClientRect();
    const s = r(".luca-mnemos-mind-stage");
    const h = r(".luca-place-page-head");
    const head = document.querySelector(".luca-place-page-head") as Element;
    return {
      stageVsPane: [
        s.left - p.left,
        s.top - p.top,
        p.right - s.right,
        p.bottom - s.bottom,
      ].map((n) => Math.round(n)),
      paneScrolls:
        pane.scrollHeight > pane.clientHeight + 1 &&
        getComputedStyle(pane).overflowY !== "hidden",
      headPointer: getComputedStyle(head).pointerEvents,
      // The head paints over the picture, which runs on under it.
      headOver: h.top >= s.top && Number(getComputedStyle(head).zIndex) > 0,
    };
  });

/** The regions' names the page shows, as boxes only (never their words). */
async function regionNames(page: Page, frame: Frame) {
  await expect
    .poll(
      () =>
        frame.evaluate(() => document.querySelectorAll(".region.on").length),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(0);
  const boxes = await frame.evaluate(() =>
    [...document.querySelectorAll(".region.on")].map((el) => {
      const r = el.getBoundingClientRect();
      return [r.left, r.top, r.right, r.bottom];
    }),
  );
  const f = await page.getByTestId("mnemos-mind-frame").boundingBox();
  const h = await page.locator(".luca-place-page-head").boundingBox();
  if (!f || !h) throw new Error("no boxes");
  const clearOfHead = boxes.every(
    ([l, t, r, b]) =>
      l + f.x >= h.x + h.width ||
      r + f.x <= h.x ||
      t + f.y >= h.y + h.height ||
      b + f.y <= h.y,
  );
  return { count: boxes.length, clearOfHead };
}

/** The recall strip, where it sits in the pane (WP-87a, Decided 5). */
async function stripOf(page: Page, frame: Frame) {
  const inner = await frame.evaluate(() => {
    const r = (id: string) =>
      (document.getElementById(id) as Element).getBoundingClientRect();
    const s = r("recall");
    const label = r("r-label");
    const cap = r("r-cap");
    const axis = document.querySelector("#r-axis span") as Element;
    return {
      left: s.left,
      right: s.right,
      bottom: s.bottom,
      width: s.width,
      track: r("r-track").width,
      capRightOfLabel: cap.left > label.right,
      sameRow: Math.abs(cap.top - label.top) < 2,
      axisPx: getComputedStyle(axis).fontSize,
      labelPx: getComputedStyle(document.getElementById("r-label") as Element)
        .fontSize,
    };
  });
  const app = await page.evaluate(() => {
    const r = (sel: string) =>
      document.querySelector(sel)?.getBoundingClientRect();
    const axis = document.querySelector(
      "[data-testid='mnemos-place'] .luca-place-page-axis",
    ) as HTMLElement;
    const a = axis.getBoundingClientRect();
    return {
      frame: r("[data-testid='mnemos-mind-frame']"),
      head: r(".luca-place-page-head"),
      pane: r("[data-testid='mnemos-place']"),
      chat: r("[data-testid='quickchat-launcher']"),
      axisRight:
        a.right - Number.parseFloat(getComputedStyle(axis).paddingRight),
    };
  });
  if (!app.frame || !app.head || !app.pane) throw new Error("no boxes");
  const left = inner.left + app.frame.left;
  const right = inner.right + app.frame.left;
  return {
    ...inner,
    leftFromHead: Math.round(left - app.head.left),
    rightFromAxis: Math.round(app.axisRight - right),
    fromBottom: Math.round(app.pane.bottom - (inner.bottom + app.frame.top)),
    clearOfChat: app.chat ? Math.round(app.chat.left - right) : 999,
  };
}

/** Presses the cell of one memory, where the engine draws it. */
async function press(page: Page, frame: Frame, id: string) {
  const at = await cellAt(page, frame, id);
  await page.mouse.click(at.x, at.y);
}

/** A row of the place's rail, by its name. */
const railRow = (page: Page, name: string) =>
  page.locator(`[data-shell-rail] button[aria-label="${name}"]`).first();

const itemInAddress = (page: Page) =>
  new URLSearchParams(page.url().split("?")[1] ?? "").get("item");

const frameLog = (page: Page) =>
  page.getByTestId("mnemos-mind-frame").getAttribute("data-feed");

/** Where the engine draws one memory, in the page's own coordinates. */
async function cellAt(page: Page, frame: Frame, id: string) {
  const at = await frame.evaluate((id) => {
    const api = (
      window as unknown as {
        __mind: {
          byId: (id: string) => number | undefined;
          where: (i: number) => { x: number; y: number } | null;
        };
      }
    ).__mind;
    const i = api.byId(id);
    return i === undefined ? null : api.where(i);
  }, id);
  const box = await page.getByTestId("mnemos-mind-frame").boundingBox();
  if (!at || !box) throw new Error(`no cell for ${id}`);
  return { x: box.x + at.x, y: box.y + at.y };
}

/** Everything the app's origin keeps, of every kind, with its size. */
async function storageOf(page: Page) {
  const client = await page.context().newCDPSession(page);
  const origin = new URL(page.url()).origin;
  const usage = (await client.send("Storage.getUsageAndQuota", {
    origin,
  })) as {
    usage: number;
    usageBreakdown: { storageType: string; usage: number }[];
  };
  await client.detach();
  const kept = await page.evaluate(async () => {
    const sizes = (store: Storage) =>
      Object.keys(store)
        .sort()
        .map((key) => [key, (store.getItem(key) ?? "").length] as const);
    return {
      localStorage: sizes(localStorage),
      sessionStorage: sizes(sessionStorage),
      indexedDB: (await indexedDB.databases()).map((d) => d.name).sort(),
      caches: (await caches.keys()).sort(),
      cookies: document.cookie.length,
    };
  });
  return {
    ...kept,
    usage: usage.usage,
    byKind: Object.fromEntries(
      usage.usageBreakdown
        .filter((b) => b.usage > 0)
        .map((b) => [b.storageType, b.usage]),
    ),
  };
}

test.describe("The mind, on the Mac's graphics card", () => {
  for (const mode of ["dark", "light"] as const)
    test(`draws Mnemos's own picture, fed from memory only, ${mode}`, async ({
      page,
    }) => {
      const requests = watchFrameRequests(page);
      const errors = await boot(page, { mode });
      // In the rail, right after At a glance.
      const rows = page.locator("[data-shell-rail] .luca-rail-row-name");
      const names = await rows.allTextContents();
      expect(names.indexOf("The mind")).toBe(names.indexOf("At a glance") + 1);
      const frame = await drawn(page);
      await page.waitForTimeout(2500);
      const facts = await frameFacts(frame);
      // WP-87a, Decided 3: one sentence, in the head's own line: the
      // place's reach, the page's awake count where it differs, the rest of
      // the page's own count line, and who remembers with it. No separate
      // count line, and no second title.
      const line = page.getByTestId("mnemos-mind-count");
      expect(facts.counts).toMatch(/memories awake/);
      const rest = await restSentence(page, facts.counts);
      await expect(line).toHaveText(rest);
      await expect(page.getByTestId("place-page-state")).toHaveText(
        `${rest} · Luca remembers with this`,
      );
      await expect(
        page.getByTestId("mnemos-mind").locator(".luca-mnemos-mind-line"),
      ).toHaveCount(0);
      await expect(
        page.getByTestId("mnemos-mind").getByRole("heading"),
      ).toHaveCount(0);
      await expect(page.getByTestId("mnemos-mind-drawing")).toHaveCount(0);
      // Only the picture and its regions' names (WP-87a, Decided 4):
      // nothing else of the page's own shows but the way back to its
      // middle, which shows only once you've moved.
      expect(
        facts.shown.filter(
          (s) => !s.startsWith("ui recenter") && !/^(nm|ct): /.test(s),
        ),
      ).toEqual([]);
      // WP-87a, Decided 1 and 2: the picture fills the pane, and the head
      // is drawn over it, the pointer passing through.
      const fill = await fills(page);
      expect(fill.stageVsPane).toEqual([0, 0, 0, 0]);
      expect(fill.paneScrolls).toBe(false);
      expect(fill.headPointer).toBe("none");
      expect(fill.headOver).toBe(true);
      // Its light follows the app's.
      const ink = await page
        .getByTestId("mnemos-mind-frame")
        .evaluate((el) => ({
          ink: el.hasAttribute("data-ink"),
          blend: getComputedStyle(el).mixBlendMode,
          filter: getComputedStyle(el).filter,
        }));
      expect(ink.ink).toBe(mode === "light");
      const hash = await shot(page, `0${mode === "dark" ? 1 : 2}-mind-${mode}`);
      // Hovering names a memory, by its first line; leaving, the count.
      const cell = await cellAt(page, frame, "her-m0347");
      await page.mouse.move(cell.x - 40, cell.y - 40);
      await page.mouse.move(cell.x, cell.y, { steps: 4 });
      await expect(line).toHaveAttribute("data-named", "");
      const named = (await line.textContent()) ?? "";
      expect(named).toMatch(/\(note \d+\)/);
      expect(named).not.toContain("\n");
      const box = await page.getByTestId("mnemos-mind-frame").boundingBox();
      if (!box) throw new Error("no frame box");
      await page.mouse.move(box.x + box.width / 2, box.y - 60, { steps: 4 });
      await expect(line).toHaveText(rest);
      await expect(line).not.toHaveAttribute("data-named", "");
      const log = await frameLog(page);
      const leaked = requests.filter(
        (r) =>
          /\/mnemos-mind\/(data\/|act)/.test(r.url) ||
          r.type === "fetch" ||
          r.type === "xhr",
      );
      expect(leaked).toEqual([]);
      expect(requests.every((r) => r.url.startsWith("/mnemos-mind/"))).toBe(
        true,
      );
      const fedInTime = await page
        .getByTestId("mnemos-mind-frame")
        .getAttribute("data-fed-in-time");
      expect(fedInTime).toBe("true");
      expect(errors).toEqual([]);
      measure(`look-${mode}`, {
        renderer: facts.renderer,
        counts: facts.counts,
        cells: facts.cells,
        light: ink,
        feed: log,
        fedInTime,
        named,
        requests,
        errors,
        hash,
      });
    });

  for (const mode of ["dark", "light"] as const)
    test(`a memory pressed opens beside it, ${mode}`, async ({ page }) => {
      const errors = await boot(page, { mode });
      const frame = await drawn(page);
      await page.waitForTimeout(1500);
      const id = "her-m0347";
      await press(page, frame, id);
      const picked = page.getByTestId("mnemos-mind-picked");
      await expect(picked).toBeVisible();
      const chosen = itemInAddress(page);
      expect(chosen).toMatch(/^her-m\d{4}$/);
      // The panel holds the memory the address holds, and the engine marks it.
      await expect(picked).toContainText(
        `(note ${Number(chosen?.slice(5)) + 1})`,
      );
      await expect
        .poll(async () => (await frameFacts(frame)).selected, {
          timeout: 10_000,
        })
        .toBeGreaterThanOrEqual(0);
      const drawing = page.getByTestId("mnemos-memory-drawing");
      await expect(drawing).toHaveAttribute("role", "img");
      const alt = await drawing.getAttribute("aria-label");
      expect(alt).toMatch(/^(A lesson|An experience), /);
      // The person's press puts them in the panel.
      await expect(picked).toBeFocused();
      // In the place's geometry (WP-87a, Decided 6, as ruled): floating
      // over the right of the picture, which stays put at the whole pane;
      // its top 12 under the head's line, its right edge on the pane's
      // right padding, its foot above the strip's room; the place's plate,
      // no bright outline; its two ways on are the place's quiet links.
      const geometry = await picked.evaluate((el) => {
        const pane = document.querySelector(
          "[data-testid='mnemos-place']",
        ) as HTMLElement;
        const line = document.querySelector(
          "[data-testid='place-page-state']",
        ) as HTMLElement;
        const p = el.getBoundingClientRect();
        const n = pane.getBoundingClientRect();
        const s = (
          document.querySelector(".luca-mnemos-mind-stage") as HTMLElement
        ).getBoundingClientRect();
        const l = line.getBoundingClientRect();
        const link = document.querySelector(
          "[data-testid='mnemos-mind-open-it']",
        ) as HTMLElement;
        const ls = getComputedStyle(link);
        return {
          belowLine: Math.round(p.top - l.bottom),
          rightFromPadding: Math.round(
            n.right -
              Number.parseFloat(getComputedStyle(pane).paddingRight) -
              p.right,
          ),
          aboveFoot: Math.round(n.bottom - p.bottom),
          stageVsPane: [
            s.left - n.left,
            s.top - n.top,
            n.right - s.right,
            n.bottom - s.bottom,
          ].map((v) => Math.round(v)),
          shadow: getComputedStyle(el).boxShadow,
          plate: el.classList.contains("luca-mnemos-plate"),
          links: [
            ...document.querySelectorAll(
              "[data-testid='mnemos-mind-picked'] button",
            ),
          ].map((b) => b.className),
          underline: ls.textDecorationLine,
          background: ls.backgroundColor,
        };
      });
      expect(geometry.belowLine).toBe(12);
      expect(Math.abs(geometry.rightFromPadding)).toBeLessThanOrEqual(1);
      expect(geometry.aboveFoot).toBeGreaterThanOrEqual(20);
      expect(geometry.stageVsPane).toEqual([0, 0, 0, 0]);
      expect(geometry.plate).toBe(true);
      expect(geometry.shadow.match(/rgb/g)?.length ?? 0).toBeLessThanOrEqual(1);
      expect(geometry.links).toEqual(["luca-mnemos-link", "luca-mnemos-link"]);
      expect(geometry.underline).toBe("underline");
      expect(geometry.background).toBe("rgba(0, 0, 0, 0)");
      await page.waitForTimeout(1800);
      // Where the page has brought it, the memory chosen is never under
      // the panel.
      const mark = await cellAt(page, frame, chosen ?? id);
      const panelBox = await picked.boundingBox();
      if (!panelBox) throw new Error("no panel box");
      expect(mark.x).toBeLessThan(panelBox.x);
      const hash = await shot(
        page,
        `0${mode === "dark" ? 3 : 4}-mind-picked-${mode}`,
      );
      // The keyboard reaches its two links.
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("mnemos-mind-open-it")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("mnemos-mind-whole")).toBeFocused();
      let close = "";
      if (mode === "dark") {
        // The drawing alone, three times its size.
        await drawing.evaluate((el) => {
          const box = el.parentElement as HTMLElement;
          const panel = el.closest("aside") as HTMLElement;
          panel.style.width = "400px";
          box.style.width = "336px";
          box.style.height = "336px";
        });
        await page.waitForTimeout(1200);
        mkdirSync(SHOTS, { recursive: true });
        await drawing.screenshot({
          path: `${SHOTS}/07-drawing-close-dark.png`,
        });
        close = createHash("sha256")
          .update(readFileSync(`${SHOTS}/07-drawing-close-dark.png`))
          .digest("hex");
        await drawing.evaluate((el) => {
          const box = el.parentElement as HTMLElement;
          box.style.width = "";
          box.style.height = "";
        });
      }
      // "The whole mind" lets go of the pick.
      await page.getByTestId("mnemos-mind-whole").press("Enter");
      await expect(picked).toHaveCount(0);
      expect(itemInAddress(page)).toBeNull();
      await expect
        .poll(async () => (await frameFacts(frame)).selected, {
          timeout: 10_000,
        })
        .toBe(-1);
      // Back brings the pick back, from the address.
      await page.goBack();
      await expect(picked).toBeVisible();
      expect(itemInAddress(page)).toBe(chosen);
      // "Open it": Memories, with it open.
      await page.getByTestId("mnemos-mind-open-it").click();
      await expect(page.getByTestId("mnemos-memory-opened")).toBeVisible();
      expect(new URLSearchParams(page.url().split("?")[1]).get("room")).toBe(
        "memories",
      );
      expect(itemInAddress(page)).toBe(chosen);
      expect(errors).toEqual([]);
      measure(`pick-${mode}`, { chosen, alt, hash, close, geometry });
    });

  test("the address holds a pick, and lands on it", async ({ page }) => {
    const errors = await boot(page, {
      hash: "/mnemos?room=mind&item=her-m0042",
    });
    const frame = await drawn(page);
    const picked = page.getByTestId("mnemos-mind-picked");
    await expect(picked).toBeVisible();
    await expect(picked).toContainText("(note 43)");
    await expect
      .poll(
        () =>
          frame.evaluate(
            () =>
              (
                window as unknown as {
                  __mind: { selected: number; byId: (id: string) => number };
                }
              ).__mind.selected ===
              (
                window as unknown as {
                  __mind: { byId: (id: string) => number };
                }
              ).__mind.byId("her-m0042"),
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
    // Escape in the picture lets go of it, as everywhere.
    await page
      .getByTestId("mnemos-mind-frame")
      .click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("Escape");
    await expect(picked).toHaveCount(0);
    expect(itemInAddress(page)).toBeNull();
    // An address naming no memory of this mind lets go of it.
    await page.goto("/#/mnemos?room=mind&item=nobody");
    await drawn(page);
    await expect(picked).toHaveCount(0);
    await expect.poll(() => itemInAddress(page)).toBeNull();
    expect(errors).toEqual([]);
  });

  test("alive while shown; gone, and costing nothing, when not", async ({
    page,
  }) => {
    const errors = await boot(page);
    const frame = await drawn(page);
    // What comes to the mind is passed in at the page's own pace.
    const before = (await probeOf(page)).pulses;
    await page.waitForTimeout(3000);
    const during = (await probeOf(page)).pulses - before;
    expect(during).toBeGreaterThanOrEqual(2);
    await page.evaluate(() =>
      (window as unknown as { mindRecall: (ids: string[]) => void }).mindRecall(
        ["her-m0100", "her-m0112"],
      ),
    );
    await expect
      .poll(
        () =>
          frame.evaluate(
            () => document.getElementById("now-text")?.textContent ?? "",
          ),
        { timeout: 10_000 },
      )
      .toContain("recalled 2 memories");
    // Each lights where it lives.
    await expect
      .poll(
        () =>
          frame.evaluate(() => {
            const api = (
              window as unknown as {
                __mind: { lit: { i: number }[]; byId: (id: string) => number };
              }
            ).__mind;
            const want = [api.byId("her-m0100"), api.byId("her-m0112")];
            return want.every((i) => api.lit.some((l) => l.i === i));
          }),
        { timeout: 10_000, intervals: [100] },
      )
      .toBe(true);
    // Another section: nothing is drawn or asked any more. The place keeps
    // the room mounted while its mind is open (WP-51, Decided 1): the frame
    // stays, paused.
    const framesOf = () =>
      frame.evaluate(
        () =>
          (window as unknown as { __mind: { frames: number } }).__mind.frames,
      );
    const sizeOf = () => frame.evaluate(() => [innerWidth, innerHeight]);
    const size = await sizeOf();
    await railRow(page, "Log").click();
    await expect(page.getByTestId("mnemos-log")).toBeVisible();
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(1);
    const kept = true;
    const off = (await probeOf(page)).pulses;
    const framesOff = await framesOf();
    await page.waitForTimeout(5000);
    const whileOff = (await probeOf(page)).pulses - off;
    expect(whileOff).toBe(0);
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
      "data-shown",
      "false",
    );
    expect(await framesOf()).toBe(framesOff);
    // Kept at its own size: nothing to redraw or resize on return.
    expect(await sizeOf()).toEqual(size);
    // Back: resumed as it was, the same frame, not built again.
    const startedBefore = await page
      .getByTestId("mnemos-mind-frame")
      .getAttribute("data-first-picture-ms");
    await railRow(page, "The mind").click();
    await drawn(page);
    expect(frame.isDetached()).toBe(false);
    const again = await page
      .getByTestId("mnemos-mind-frame")
      .getAttribute("data-first-picture-ms");
    expect(again).toBe(startedBefore);
    await expect
      .poll(async () => (await probeOf(page)).pulses, { timeout: 5000 })
      .toBeGreaterThan(off);
    // The window hidden (WP-85, Decided 1): the place's one clock. For two
    // minutes the frame is kept, paused: it draws nothing and asks nothing,
    // and shown again it is the same picture, nothing read or made again.
    // After two hidden minutes it is destroyed, still hidden.
    const hide = (state: "hidden" | "visible") =>
      page.evaluate((state) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => state,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, state);
    const notebookReads = async () =>
      (await probeOf(page)).calls.filter(
        (c) => c.part === "memories" || c.part === "life",
      ).length;
    await page.clock.install();
    const readsBeforeHide = await notebookReads();
    await hide("hidden");
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
      "data-shown",
      "false",
    );
    const framesHidden = await framesOf();
    const pulsesHidden = (await probeOf(page)).pulses;
    await page.clock.fastForward("00:10");
    expect(frame.isDetached()).toBe(false);
    expect(await framesOf()).toBe(framesHidden);
    expect((await probeOf(page)).pulses - pulsesHidden).toBe(0);
    await hide("visible");
    await drawn(page);
    expect(frame.isDetached()).toBe(false);
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
      "data-first-picture-ms",
      startedBefore ?? "",
    );
    expect(await notebookReads()).toBe(readsBeforeHide);
    // Hidden two minutes: let go while still hidden.
    await hide("hidden");
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
      "data-shown",
      "false",
    );
    const hiddenAt = (await probeOf(page)).pulses;
    await page.clock.fastForward("02:10");
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(0);
    expect(mindFrame(page)).toBeNull();
    expect((await probeOf(page)).pulses - hiddenAt).toBe(0);
    await hide("visible");
    await drawn(page);
    expect(await notebookReads()).toBeGreaterThan(readsBeforeHide);
    expect(errors).toEqual([]);
    measure("alive", {
      pulsesIn3s: during,
      pulsesWhileOff5s: whileOff,
      keptMountedWhileOff: kept,
      reopenFirstPictureMs: Number(again),
    });
  });

  test("reduced motion: the engine's own still way", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors = await boot(page);
    const frame = await drawn(page);
    const reduce = await frame.evaluate(
      () => matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
    expect(reduce).toBe(true);
    // It settles and stops drawing: no turn, no walk.
    await expect
      .poll(
        () =>
          frame.evaluate(
            () =>
              (window as unknown as { __mind: { looping: boolean } }).__mind
                .looping,
          ),
        { timeout: 20_000 },
      )
      .toBe(false);
    const frames = () =>
      frame.evaluate(
        () =>
          (window as unknown as { __mind: { frames: number } }).__mind.frames,
      );
    const a = await frames();
    await page.waitForTimeout(3000);
    const b = await frames();
    expect(b - a).toBe(0);
    expect(errors).toEqual([]);
    measure("reduced-motion", { framesIn3sAtRest: b - a });
  });

  test("an older Mnemos: the foundation's plain line", async ({ page }) => {
    const errors = await boot(page, { older: true });
    await expect(page.getByTestId("mnemos-needs-newer")).toHaveText(
      "The mind needs a newer Mnemos. Updating Mnemos brings it.",
    );
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(0);
    await shot(page, "06-old-engine-dark");
    expect(errors).toEqual([]);
  });

  test("3,000 memories: first picture, frame rate, memory", async ({
    page,
  }) => {
    const errors = await boot(page, {
      count: 3000,
      hash: "/mnemos?room=glance",
    });
    await expect(page.getByTestId("mnemos-board")).toBeVisible({
      timeout: 60_000,
    });
    const heap = () =>
      page.evaluate(
        () =>
          (performance as unknown as { memory?: { usedJSHeapSize: number } })
            .memory?.usedJSHeapSize ?? 0,
      );
    const without = await heap();
    // The app's own reminder check writes its mark every 30 s
    // (useReminderNotifications): listed once it has, so that the two lists
    // differ only by what the visit kept.
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            Object.keys(localStorage).some((k) =>
              k.startsWith("buzz:lastReminderCheck:"),
            ),
          ),
        { timeout: 45_000, intervals: [500] },
      )
      .toBe(true);
    const storedBefore = await storageOf(page);
    await railRow(page, "The mind").click();
    // While the first picture is made: one quiet line in the middle.
    const building = page.getByTestId("mnemos-mind-drawing");
    await expect(building).toHaveText("Drawing the mind…");
    await expect(building).toHaveAttribute("role", "status");
    const frame = await drawn(page);
    await expect(building).toHaveCount(0);
    const first = Number(
      await page
        .getByTestId("mnemos-mind-frame")
        .getAttribute("data-first-picture-ms"),
    );
    const facts = await frameFacts(frame);
    const frames = () =>
      frame.evaluate(
        () =>
          (window as unknown as { __mind: { frames: number } }).__mind.frames,
      );
    // Ten seconds turning on its own, as it does after it's drawn.
    let a = await frames();
    let t = Date.now();
    await page.waitForTimeout(10_000);
    const idleFps = ((await frames()) - a) / ((Date.now() - t) / 1000);
    // Ten seconds with a hand on it: dragged round and round.
    const box = await page.getByTestId("mnemos-mind-frame").boundingBox();
    if (!box) throw new Error("no box");
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    a = await frames();
    t = Date.now();
    for (let k = 0; Date.now() - t < 10_000; k++) {
      await page.mouse.move(
        cx + Math.cos(k / 12) * 160,
        cy + Math.sin(k / 12) * 90,
      );
      await page.waitForTimeout(16);
    }
    const dragFps = ((await frames()) - a) / ((Date.now() - t) / 1000);
    await page.mouse.up();
    // At rest later, once what arrived has cooled (the engine animates new
    // arrivals for 40 s) and while it still turns (30 s after the last
    // touch): its slow turn alone.
    await page.mouse.move(cx, box.y - 60);
    await page.waitForTimeout(22_000);
    a = await frames();
    t = Date.now();
    await page.waitForTimeout(5_000);
    const laterRestFps = ((await frames()) - a) / ((Date.now() - t) / 1000);
    const withMind = await heap();
    const frameHeap = await frame.evaluate(
      () =>
        (performance as unknown as { memory?: { usedJSHeapSize: number } })
          .memory?.usedJSHeapSize ?? 0,
    );
    const built = await frame.evaluate(
      () => (window as unknown as { __mind: { built: unknown } }).__mind.built,
    );
    await page.waitForTimeout(1500);
    await shot(page, "08-mind-3000-dark");
    // Nothing of the mind is left in the app's storage: listed before the
    // visit, and after it (on the same section), every kind, the same.
    await railRow(page, "At a glance").click();
    await expect(page.getByTestId("mnemos-board")).toBeVisible();
    await page.waitForTimeout(1000);
    const storedAfter = await storageOf(page);
    expect(storedAfter).toEqual(storedBefore);
    const afterGone = await heap();
    // Shown again: the picture kept while the mind is open, resumed.
    await railRow(page, "The mind").click();
    await drawn(page);
    const again = Number(
      await page
        .getByTestId("mnemos-mind-frame")
        .getAttribute("data-first-picture-ms"),
    );
    expect(errors).toEqual([]);
    measure("three-thousand", {
      renderer: facts.renderer,
      counts: facts.counts,
      cells: facts.cells,
      firstPictureMs: first,
      firstPictureAgainMs: again,
      idleFps: Math.round(idleFps * 10) / 10,
      dragFps: Math.round(dragFps * 10) / 10,
      laterRestFps: Math.round(laterRestFps * 10) / 10,
      storedBefore,
      storedAfter,
      jsHeapMbWithoutMind: Math.round(without / 1e5) / 10,
      jsHeapMbWithMind: Math.round(withMind / 1e5) / 10,
      jsHeapMbFrameRealm: Math.round(frameHeap / 1e5) / 10,
      jsHeapMbAfterGone: Math.round(afterGone / 1e5) / 10,
      built,
    });
  });
});

/** A whole-window picture for WP-51, its hash. */
async function shot51(page: Page, name: string) {
  await waitForAnimations(page);
  await page.waitForTimeout(400);
  mkdirSync(SHOTS51, { recursive: true });
  const path = `${SHOTS51}/${name}.png`;
  await page.screenshot({ path });
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** A change a person could see: more than this many levels of 255. */
const VISIBLE_LEVELS = 8;

/**
 * How many pixels of two same-sized PNG captures differ by more than
 * VISIBLE_LEVELS in any colour. Decoded in the page on a canvas that reads
 * back exactly (no graphics card in between).
 */
async function pixelsMovedBetween(page: Page, a: Buffer, b: Buffer) {
  return page.evaluate(
    async ({ first, second, levels }) => {
      const read = async (base64: string) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(
          new Blob([bytes], { type: "image/png" }),
          { colorSpaceConversion: "none", premultiplyAlpha: "none" },
        );
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("no canvas to read the picture on");
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      };
      const [x, y] = await Promise.all([read(first), read(second)]);
      if (x.length !== y.length) return Number.POSITIVE_INFINITY;
      let moved = 0;
      for (let i = 0; i < x.length; i += 4) {
        if (
          Math.abs(x[i] - y[i]) > levels ||
          Math.abs(x[i + 1] - y[i + 1]) > levels ||
          Math.abs(x[i + 2] - y[i + 2]) > levels ||
          Math.abs(x[i + 3] - y[i + 3]) > levels
        )
          moved++;
      }
      return moved;
    },
    {
      first: a.toString("base64"),
      second: b.toString("base64"),
      levels: VISIBLE_LEVELS,
    },
  );
}

/** The engine's own pick, in the frame: whether it is this memory. */
const pickedInFrame = (frame: Frame, id: string) =>
  frame.evaluate((id) => {
    const api = (
      window as unknown as {
        __mind: { selected: number; byId: (id: string) => number };
      }
    ).__mind;
    return api.selected === api.byId(id);
  }, id);

test.describe("The place, joined (WP-51)", () => {
  test("an empty mind says it has nothing to draw, not that this Mac can't", async ({
    page,
  }) => {
    const errors = await boot(page, { count: 0 });
    const line = page.getByTestId("mnemos-mind-empty");
    await expect(line).toHaveText(
      "Heron has no memories yet, so there is nothing to draw.",
    );
    await expect(page.getByTestId("mnemos-mind-cannot")).toHaveCount(0);
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(0);
    // In the can't-draw line's own place and style.
    const style = await line.evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        cls: el.className,
        color: s.color,
        position: s.position,
        align: s.textAlign,
      };
    });
    expect(style.cls).toBe("luca-mnemos-mind-note text-sm");
    expect(style.position).toBe("absolute");
    expect(style.align).toBe("center");
    await shot51(page, "07-empty-mind");
    expect(errors).toEqual([]);
  });

  test("reduced motion, measured at rest: after something arrives and its glow has cooled, the picture is still", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors = await boot(page);
    const frame = await drawn(page);
    const frames = () =>
      frame.evaluate(
        () =>
          (window as unknown as { __mind: { frames: number } }).__mind.frames,
      );
    const over = async (ms: number) => {
      const a = await frames();
      await page.waitForTimeout(ms);
      return (await frames()) - a;
    };
    const picture = () =>
      page.getByTestId("mnemos-mind-frame").screenshot({ animations: "allow" });
    const looping = () =>
      frame.evaluate(
        () =>
          (window as unknown as { __mind: { looping: boolean } }).__mind
            .looping,
      );
    // Its first picture settles, then it stops drawing.
    const firstSeconds = await over(3000);
    const shownAt = Date.now();
    await expect.poll(looping, { timeout: 30_000 }).toBe(false);
    const settledAfterMs = Date.now() - shownAt + 3000;
    const settled = await over(3000);
    // Something comes to it: the engine lights the recalled memories and
    // their fibres (its answer to the event), then lets them go.
    await page.evaluate(() =>
      (window as unknown as { mindRecall: (ids: string[]) => void }).mindRecall(
        ["her-m0100", "her-m0112"],
      ),
    );
    await expect
      .poll(
        () =>
          frame.evaluate(
            () => document.getElementById("now-text")?.textContent ?? "",
          ),
        { timeout: 10_000 },
      )
      .toContain("recalled 2 memories");
    const arrived = Date.now();
    const answering = await over(3000);
    // That answer's light goes out on its own ease, and the drawing stops.
    await expect.poll(looping, { timeout: 40_000 }).toBe(false);
    const answeredForMs = Date.now() - arrived;
    // After it, nothing turns or pulses on its own: the same picture
    // seconds apart. Not the same bytes: two captures of a still canvas on
    // the Mac's graphics card come back in one of two encodings, a few
    // thousandths apart (at most 3 of 255 on one pixel in seventy, with no
    // frame drawn between them; WP-57). A frame drawn, a glow that moves, a
    // cell that turns all move pixels far more than that.
    const a = await picture();
    const between = await over(4000);
    const b = await picture();
    const pixelsMoved = await pixelsMovedBetween(page, a, b);
    // And measured at rest, once the glow has cooled (40 s): no frames.
    await page.waitForTimeout(Math.max(0, 41_000 - (Date.now() - arrived)));
    const atRest = await over(5000);
    measure("51-reduced-motion", {
      framesInFirst3s: firstSeconds,
      settledAfterMs,
      framesIn3sSettled: settled,
      framesIn3sAnsweringARecall: answering,
      answerDrawnForMs: answeredForMs,
      framesIn4sAfterTheAnswer: between,
      pixelsMovedAfterTheAnswer: pixelsMoved,
      framesIn5sAtRest41sAfter: atRest,
    });
    expect(settled).toBe(0);
    expect(between).toBe(0);
    expect(pixelsMoved).toBe(0);
    expect(atRest).toBe(0);
    expect(errors).toEqual([]);
  });

  test("reduced motion turned on while the mind is kept: its frame is made again, and it is still", async ({
    page,
  }) => {
    const errors = await boot(page);
    const first = await drawn(page);
    const turning = await first.evaluate(
      () => matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
    expect(turning).toBe(false);
    // Away to another section (kept, paused), the setting changes, back.
    await page.getByTestId("place-row-memories").click();
    await expect(page.getByTestId("mnemos-memories")).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await railRow(page, "The mind").click();
    await expect.poll(() => first.isDetached(), { timeout: 10_000 }).toBe(true);
    const again = await drawn(page);
    expect(
      await again.evaluate(
        () => matchMedia("(prefers-reduced-motion: reduce)").matches,
      ),
    ).toBe(true);
    const frames = () =>
      again.evaluate(
        () =>
          (window as unknown as { __mind: { frames: number } }).__mind.frames,
      );
    await expect
      .poll(
        () =>
          again.evaluate(
            () =>
              (window as unknown as { __mind: { looping: boolean } }).__mind
                .looping,
          ),
        { timeout: 30_000 },
      )
      .toBe(false);
    const x = await frames();
    await page.waitForTimeout(3000);
    const stillFrames = (await frames()) - x;
    // And while it is shown, the setting changing makes it again too.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(() => again.isDetached(), { timeout: 10_000 }).toBe(true);
    await drawn(page);
    measure("51-reduced-motion-switched", { framesIn3sAtRest: stillFrames });
    expect(stillFrames).toBe(0);
    expect(errors).toEqual([]);
  });

  test("kept while its mind is open; gone when the place is left or another mind is shown", async ({
    page,
  }) => {
    const errors = await boot(page, { hash: "/mnemos?room=log", second: true });
    await expect(page.getByTestId("mnemos-log")).toBeVisible();
    // Not made until The mind is first shown.
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(0);
    await railRow(page, "The mind").click();
    const first = await drawn(page);
    const started = await page
      .getByTestId("mnemos-mind-frame")
      .getAttribute("data-first-picture-ms");
    // Another section: kept, paused, the same frame.
    await page.getByTestId("place-row-memories").click();
    await expect(page.getByTestId("mnemos-memories")).toBeVisible();
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
      "data-shown",
      "false",
    );
    expect(first.isDetached()).toBe(false);
    await railRow(page, "The mind").click();
    await drawn(page);
    expect(first.isDetached()).toBe(false);
    expect(
      await page
        .getByTestId("mnemos-mind-frame")
        .getAttribute("data-first-picture-ms"),
    ).toBe(started);
    // The place left: gone; back in another section, not made again.
    await page.getByTestId("place-row-memories").click();
    await page.getByTestId("open-brain-setup").click();
    await expect(page).toHaveURL(/#\/brain/);
    await expect.poll(() => first.isDetached()).toBe(true);
    await page.getByTestId("open-mnemos-place").click();
    await expect(page.getByTestId("mnemos-memories")).toBeVisible();
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(0);
    // Another mind: its own picture; the first one's is gone.
    await railRow(page, "The mind").click();
    const heron = await drawn(page);
    await page.getByTestId("mnemos-rail-mind-button").click();
    await page.getByTestId("mnemos-mind-egret").click();
    await expect.poll(() => heron.isDetached()).toBe(true);
    await expect(page.getByTestId("mnemos-rail-mind-button")).toContainText(
      "Egret",
    );
    expect(errors).toEqual([]);
  });

  test("from a memory to the mind: See it in the mind lands on the pick", async ({
    page,
  }) => {
    const errors = await boot(page, {
      hash: "/mnemos?room=memories&item=her-m0042",
    });
    const opened = page.getByTestId("mnemos-memory-opened");
    await expect(opened.getByTestId("mnemos-memory-drawing")).toBeVisible();
    const link = opened.getByTestId("mnemos-memory-to-mind");
    await expect(link).toHaveText("See it in the mind");
    // With its quiet line, not among the acts.
    expect(
      await link.evaluate((el) => ({
        line: !!el.closest("[data-testid='mnemos-memory-line']"),
        acts: !!el.closest(".luca-mnemos-acts"),
      })),
    ).toEqual({ line: true, acts: false });
    // The place's step between a memory's words and its quiet line.
    const step = (root: string, words: string) =>
      page.evaluate(
        ({ root, words }) => {
          const el = document.querySelector(root);
          const w = el?.querySelector(words)?.getBoundingClientRect();
          const l = el
            ?.querySelector(".luca-mnemos-quietline")
            ?.getBoundingClientRect();
          return w && l ? Math.round(l.top - w.bottom) : -1;
        },
        { root, words },
      );
    const inMemories = await step(
      "[data-testid='mnemos-memory-opened']",
      ".luca-mnemos-words",
    );
    await link.click();
    await expect(page).toHaveURL(/room=mind&item=her-m0042/);
    const frame = await drawn(page);
    const picked = page.getByTestId("mnemos-mind-picked");
    await expect(picked).toContainText("(note 43)");
    await expect
      .poll(() => pickedInFrame(frame, "her-m0042"), { timeout: 10_000 })
      .toBe(true);
    const inPanel = await step(
      "[data-testid='mnemos-mind-picked']",
      ".luca-mnemos-mind-words",
    );
    expect(inMemories).toBeGreaterThan(0);
    expect(Math.abs(inPanel - inMemories)).toBeLessThanOrEqual(1);
    await page.waitForTimeout(1800);
    const landed = await shot51(page, "02-mind-from-memory");
    // The whole mind, then another memory pressed: its panel.
    await page.getByTestId("mnemos-mind-whole").click();
    await expect(picked).toHaveCount(0);
    await page.waitForTimeout(1500);
    await press(page, frame, "her-m0347");
    await expect(picked).toBeVisible();
    await expect(picked).not.toContainText("(note 43)");
    await expect(picked).toBeFocused();
    await page.waitForTimeout(1800);
    const panel = await shot51(page, "05-mind-picked-panel");
    expect(panel).not.toBe(landed);
    expect(errors).toEqual([]);
    measure("wp51-from-memory", { inMemories, inPanel, landed, panel });
  });

  test("recall reaches the picture: the engine's log, and its track", async ({
    page,
  }) => {
    const errors = await boot(page, { recalls: true });
    const frame = await drawn(page);
    const track = () =>
      frame.evaluate(() => {
        const r = document.getElementById("recall");
        return {
          shown:
            !!r &&
            !r.hidden &&
            getComputedStyle(r).display !== "none" &&
            r.getBoundingClientRect().height > 0,
          ticks: document.querySelectorAll("#r-ticks i").length,
          cap: document.getElementById("r-cap")?.textContent?.trim() ?? "",
        };
      });
    await expect
      .poll(async () => (await track()).shown, {
        timeout: 20_000,
      })
      .toBe(true);
    // Two times several came back together; the one alone isn't marked.
    expect(await track()).toEqual({
      shown: true,
      ticks: 2,
      cap: "2 times · choose one to see it again",
    });
    // WP-87a, Decided 5: one strip along the pane's foot, from the head's
    // left edge to the reading axis's right (clear of the Quick Chat
    // button), 20 above the bottom; the label left and the count right on
    // its first row, the track the strip's whole width, the axis at 11.
    const strip = await stripOf(page, frame);
    expect(Math.abs(strip.leftFromHead)).toBeLessThanOrEqual(1);
    expect(strip.rightFromAxis).toBeGreaterThanOrEqual(-1);
    expect(Math.abs(strip.fromBottom - 20)).toBeLessThanOrEqual(1);
    expect(strip.clearOfChat).toBeGreaterThanOrEqual(8);
    expect(Math.abs(strip.track - strip.width)).toBeLessThanOrEqual(1);
    expect(strip.capRightOfLabel).toBe(true);
    expect(strip.sameRow).toBe(true);
    expect(strip.axisPx).toBe("11px");
    expect(strip.labelPx).toBe("12px");
    measure("wp51-recall", { ...(await track()), strip });
    expect(errors).toEqual([]);
  });
});

test.describe("WP-87a, the mind owns its page", () => {
  test("the picture fills the pane; one sentence; named regions; the docked strip; no zero in the rail", async ({
    page,
  }) => {
    const errors = await boot(page, { count: 2400, recalls: true });
    const frame = await drawn(page);
    // Decided 1: edge to edge and top to bottom; the pane doesn't scroll.
    const fill = await fills(page);
    expect(fill.stageVsPane).toEqual([0, 0, 0, 0]);
    expect(fill.paneScrolls).toBe(false);
    // Decided 2: the head is where it is in every room, drawn over it.
    const here = await page.locator(".luca-place-page-head").boundingBox();
    expect(fill.headOver).toBe(true);
    expect(fill.headPointer).toBe("none");
    // Decided 3: one sentence at rest, in the head's line.
    const facts = await frameFacts(frame);
    const rest = await restSentence(page, facts.counts);
    await expect(page.getByTestId("place-page-state")).toHaveText(
      `${rest} · Luca remembers with this`,
    );
    // Decided 4: the regions are named, a moment after the picture, and
    // no name sits under the head or the strip.
    const names = await regionNames(page, frame);
    expect(names.count).toBeGreaterThan(0);
    expect(names.clearOfHead).toBe(true);
    const style = await frame.evaluate(() => {
      const el = document.querySelector(".region.on") as Element;
      const cs = getComputedStyle(el);
      const nm = getComputedStyle(el.querySelector(".nm") as Element);
      const ct = getComputedStyle(el.querySelector(".ct") as Element);
      return {
        size: cs.fontSize,
        shadows: cs.textShadow.split(/,(?![^(]*\))/).length,
        background: getComputedStyle(el).backgroundColor,
        inks: [nm.color === ct.color, nm.fontWeight, ct.fontWeight],
      };
    });
    expect(style.size).toBe("11px");
    // A map's names and figures: one ink, told apart by weight.
    expect(style.inks).toEqual([true, "500", "400"]);
    expect(style.shadows).toBeLessThanOrEqual(3);
    // Every word on the picture carries the floor's halo: the head's too.
    const halo = await page.evaluate(() =>
      [".luca-place-page-name", "[data-testid='place-page-state']"].map(
        (q) =>
          getComputedStyle(
            document.querySelector(q) as Element,
          ).textShadow.split(/,(?![^(]*\))/).length,
      ),
    );
    expect(halo).toEqual([3, 3]);
    // Decided 5: the recall strip, docked.
    const strip = await stripOf(page, frame);
    expect(Math.abs(strip.leftFromHead)).toBeLessThanOrEqual(1);
    expect(strip.rightFromAxis).toBeGreaterThanOrEqual(-1);
    expect(Math.abs(strip.fromBottom - 20)).toBeLessThanOrEqual(1);
    expect(strip.clearOfChat).toBeGreaterThanOrEqual(8);
    expect(Math.abs(strip.track - strip.width)).toBeLessThanOrEqual(1);
    const stripBox = await frame.evaluate(() => {
      const r = (
        document.getElementById("recall") as Element
      ).getBoundingClientRect();
      return [r.left, r.top, r.right, r.bottom];
    });
    const clearOfStrip = await frame.evaluate(
      ([l, t, r, b]) =>
        [...document.querySelectorAll(".region.on")].every((el) => {
          const n = el.getBoundingClientRect();
          return n.left >= r || n.right <= l || n.top >= b || n.bottom <= t;
        }),
      stripBox,
    );
    expect(clearOfStrip).toBe(true);
    // Decided 7: a room with nothing in it prints no number in the rail.
    await expect(railRow(page, "Shared")).toBeVisible();
    await expect(
      page.locator('[data-shell-rail] button[aria-label="Shared, 0"]'),
    ).toHaveCount(0);
    const zeros = await page.evaluate(() =>
      [...document.querySelectorAll("[data-shell-rail] .luca-rail-note")]
        .map((n) => n.textContent?.trim())
        .filter((t) => t === "0"),
    );
    expect(zeros).toEqual([]);
    // The head is the same box in Memories.
    await page
      .locator('[data-shell-rail] button[title="Memories"]')
      .first()
      .click();
    await expect(page.getByTestId("mnemos-mind")).toHaveAttribute(
      "data-shown",
      "false",
    );
    const there = await page.locator(".luca-place-page-head").boundingBox();
    expect(here?.x).toBe(there?.x);
    expect(here?.y).toBe(there?.y);
    expect(errors).toEqual([]);
    measure("wp87-owns-page", { fill, names, style, strip, here, there });
  });

  test("860 and narrower: a memory picked shows above a wide, short panel; the strip yields when it must", async ({
    page,
  }) => {
    const errors = await boot(page, { recalls: true });
    // The app's sidebar folds below this width, so the window narrows
    // once the place is up.
    await drawn(page);
    await page.setViewportSize({ width: 760, height: 560 });
    const frame = await drawn(page);
    await page.waitForTimeout(1500);
    const id = "her-m0347";
    await press(page, frame, id);
    const picked = page.getByTestId("mnemos-mind-picked");
    await expect(picked).toBeVisible();
    const chosen = itemInAddress(page) ?? id;
    await page.waitForTimeout(1800);
    const fill = await fills(page);
    expect(fill.stageVsPane).toEqual([0, 0, 0, 0]);
    const where = await page
      .getByTestId("mnemos-mind")
      .getAttribute("data-panel");
    expect(["a", "b", "c"]).toContain(where);
    // The page centres the memory at mid-height; the panel starts under its
    // disc, never under 96, its foot over the strip or, the strip yielding,
    // over the pane's foot.
    const mark = await cellAt(page, frame, chosen);
    const panel = await picked.boundingBox();
    const strip = await frame.evaluate(() => {
      const el = document.getElementById("recall") as HTMLElement;
      return {
        top: el.getBoundingClientRect().top,
        opacity: getComputedStyle(el).opacity,
      };
    });
    const box = await page.getByTestId("mnemos-mind-frame").boundingBox();
    if (!panel || !box) throw new Error("no boxes");
    expect(panel.y).toBeGreaterThanOrEqual(mark.y + 22);
    expect(panel.height).toBeGreaterThanOrEqual(96);
    const foot =
      where === "a" ? box.y + strip.top - 12 : box.y + box.height - 20;
    expect(Math.abs(foot - (panel.y + panel.height))).toBeLessThanOrEqual(1);
    expect(strip.opacity).toBe(where === "a" ? "1" : "0");
    // Laid out wide: the mark at the left, the words beside it; dropped
    // only at the last step.
    const drawing = page.getByTestId("mnemos-memory-drawing");
    if (where === "c") await expect(drawing).toBeHidden();
    else {
      await expect(drawing).toBeVisible();
      const d = await drawing.boundingBox();
      const words = await picked
        .locator(".luca-mnemos-mind-words")
        .boundingBox();
      expect(d && words && d.x + d.width <= words.x).toBe(true);
    }
    // The quiet line breaks only between its parts: no row ends on a
    // drawn dot.
    const dots = await page
      .getByTestId("mnemos-mind-picked-line")
      .evaluate((el) =>
        [...el.querySelectorAll(".luca-mnemos-mind-dot")].map((d) => {
          const next =
            d.parentElement?.nextElementSibling?.getBoundingClientRect();
          const at = d.getBoundingClientRect();
          return {
            wraps: Boolean(next && next.top > at.bottom - 2),
            drawn: getComputedStyle(d).visibility !== "hidden",
          };
        }),
      );
    expect(dots.every((d) => !(d.wraps && d.drawn))).toBe(true);
    // Escape in the panel lets it go, and the keyboard is back in the
    // picture; the strip comes back.
    await expect(picked).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picked).toHaveCount(0);
    await expect(page.getByTestId("mnemos-mind-frame")).toBeFocused();
    await expect
      .poll(() =>
        frame.evaluate(
          () =>
            getComputedStyle(document.getElementById("recall") as Element)
              .opacity,
        ),
      )
      .toBe("1");
    expect(errors).toEqual([]);
    measure("wp87-narrow-picked", { where, mark, panel, strip });
  });
});

test.describe("WP-87b, the mind's ink", () => {
  for (const mode of ["dark", "light"] as const)
    test(`the words on the picture read in both themes: a halo by night, a casing by day (${mode})`, async ({
      page,
    }) => {
      const errors = await boot(page, { mode, count: 2400 });
      const frame = await drawn(page);
      await regionNames(page, frame);
      const day = mode === "light";
      const split = (shadow: string) =>
        shadow === "none" ? [] : shadow.split(/,(?![^(]*\))/);
      // The regions' names in the page: the floor's halo by night; by day a
      // casing in the paper's colour under the letters, and the soft outer
      // halo only.
      const names = await frame.evaluate(() => {
        const floor = getComputedStyle(document.documentElement)
          .getPropertyValue("--floor")
          .trim();
        const nm = getComputedStyle(
          document.querySelector(".region.on .nm") as Element,
        );
        const region = getComputedStyle(
          document.querySelector(".region.on") as Element,
        );
        return {
          floor,
          shadow: region.textShadow,
          stroke: nm.getPropertyValue("-webkit-text-stroke-width"),
          strokeColor: nm.getPropertyValue("-webkit-text-stroke-color"),
          paint: nm.getPropertyValue("paint-order"),
        };
      });
      expect(names.floor).not.toBe("");
      if (day) {
        expect(names.stroke).toBe("2px");
        // the stroke under the fill: "stroke fill", which Chromium gives
        // back in its shortest form, "stroke"
        expect(names.paint).toMatch(/^stroke( fill)?$/);
        expect(split(names.shadow)).toHaveLength(2);
      } else {
        expect(names.stroke).toBe("0px");
        expect(split(names.shadow)).toHaveLength(3);
      }
      // The head over the picture: the same, in the app's own surface.
      const head = await page.evaluate(() =>
        [".luca-place-page-name", "[data-testid='place-page-state']"].map(
          (q) => {
            const cs = getComputedStyle(document.querySelector(q) as Element);
            return {
              shadow: cs.textShadow,
              stroke: cs.getPropertyValue("-webkit-text-stroke-width"),
              paint: cs.getPropertyValue("paint-order"),
            };
          },
        ),
      );
      for (const h of head) {
        if (day) {
          expect(h.stroke).toBe("2px");
          expect(h.paint).toMatch(/^stroke( fill)?$/);
          expect(split(h.shadow)).toHaveLength(2);
        } else {
          expect(h.stroke).toBe("0px");
          expect(split(h.shadow)).toHaveLength(3);
        }
      }
      expect(errors).toEqual([]);
      measure(`wp87b-look-${mode}`, { names, head });
    });

  const INK = "luca-mind-ink";
  const stored = (page: Page) =>
    page.evaluate((key) => localStorage.getItem(key), INK);
  const wordsNow = (page: Page) =>
    page.getByTestId("mnemos-mind-ink-disc").getAttribute("aria-valuetext");

  test("the well: a 14px disc in a 28px target at the pane's top right; the wheel opens under it; Escape gives focus back", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1311, height: 995 });
    const errors = await boot(page);
    await drawn(page);
    const well = page.getByTestId("mnemos-mind-ink-well");
    await expect(well).toHaveAccessibleName("The mind's colour");
    const target = await well.boundingBox();
    const disc = await page.locator(".luca-mnemos-ink-well-disc").boundingBox();
    const pane = await page.getByTestId("mnemos-mind-frame").boundingBox();
    const name = await page.locator(".luca-place-page-name").boundingBox();
    if (!target || !disc || !pane || !name) throw new Error("no boxes");
    expect(target.width).toBeGreaterThanOrEqual(28);
    expect(target.height).toBeGreaterThanOrEqual(28);
    expect(Math.abs(disc.width - 14)).toBeLessThan(0.5);
    // at the pane's top right, on the name's line, clear of the name
    expect(pane.x + pane.width - (target.x + target.width)).toBeLessThan(32);
    expect(
      Math.abs(target.y + target.height / 2 - (name.y + name.height / 2)),
    ).toBeLessThan(6);
    expect(target.x).toBeGreaterThan(name.x + name.width);
    await well.click();
    const wheel = page.getByTestId("mnemos-mind-ink-wheel");
    await expect(wheel).toBeVisible();
    await waitForAnimations(page);
    const open = await wheel.boundingBox();
    if (!open) throw new Error("no wheel");
    // anchored under the well, right edges aligned
    expect(open.y).toBeGreaterThanOrEqual(target.y + target.height);
    expect(
      Math.abs(open.x + open.width - (target.x + target.width)),
    ).toBeLessThan(1.5);
    await expect(page.getByTestId("mnemos-mind-ink-disc")).toHaveAttribute(
      "role",
      "slider",
    );
    await page.getByTestId("mnemos-mind-ink-disc").focus();
    await page.keyboard.press("Escape");
    await expect(wheel).toHaveCount(0);
    await expect(well).toBeFocused();
    // nothing was chosen, so nothing was kept
    expect(await stored(page)).toBeNull();
    expect(errors).toEqual([]);
    measure("wp87b-well", { target, disc, pane, name, open });
  });

  test("the wheel's keys: 5 degrees, 5 percent, Shift three times, Home to Ink; kept as two numbers, said in the caption's words", async ({
    page,
  }) => {
    const errors = await boot(page);
    await drawn(page);
    await page.getByTestId("mnemos-mind-ink-well").click();
    const disc = page.getByTestId("mnemos-mind-ink-disc");
    await disc.focus();
    await expect(disc).toHaveAttribute("aria-valuetext", "Default");
    const keep = async () => {
      const raw = await stored(page);
      const v = JSON.parse(raw ?? "null") as Record<string, number>;
      // the stored shape holds the hue and the amount, and nothing else
      expect(Object.keys(v).sort()).toEqual(["a", "h"]);
      expect(typeof v.h).toBe("number");
      expect(typeof v.a).toBe("number");
      // what a reader hears is what the caption shows
      await expect(page.getByTestId("mnemos-mind-ink-words")).toHaveText(
        (await wordsNow(page)) ?? "",
      );
      return v;
    };
    const path: { key: string; h: number; a: number; said: string | null }[] =
      [];
    const press = async (key: string) => {
      await page.keyboard.press(key);
      const v = await keep();
      path.push({ key, ...v, said: await wordsNow(page) } as never);
      return v;
    };
    const ink = await press("Home");
    expect(ink.a).toBe(0);
    await expect(disc).toHaveAttribute("aria-valuetext", "Ink");
    expect((await press("ArrowUp")).a).toBe(0.05);
    expect((await press("ArrowUp")).a).toBe(0.1);
    await expect(disc).toHaveAttribute("aria-valuetext", /^[A-Z][a-z]+, 10%$/);
    expect((await press("Shift+ArrowUp")).a).toBe(0.25);
    expect((await press("ArrowDown")).a).toBe(0.2);
    const turned = await press("ArrowRight");
    expect(turned.h).toBeCloseTo((ink.h + 5) % 360, 5);
    const back = await press("Shift+ArrowLeft");
    expect(back.h).toBeCloseTo((ink.h - 10 + 360) % 360, 5);
    await expect(disc).toHaveAttribute("aria-valuetext", /, 20%$/);
    await expect(disc).toHaveAttribute("aria-valuenow", "20");
    expect((await press("Home")).a).toBe(0);
    await expect(disc).toHaveAttribute("aria-valuetext", "Ink");
    // one Tab stop: the hint is said once, by the disc
    await expect(disc).toHaveAccessibleDescription(
      "Left and right change the colour, up and down change how much. Home for ink.",
    );
    expect(errors).toEqual([]);
    measure("wp87b-keys", path);
  });

  test("Default: the button forgets the choice, the keyboard stays on the wheel", async ({
    page,
  }) => {
    await page.addInitScript((key) => {
      if (window === window.top)
        localStorage.setItem(key, JSON.stringify({ h: 145, a: 0.6 }));
    }, INK);
    const errors = await boot(page);
    await drawn(page);
    await page.getByTestId("mnemos-mind-ink-well").click();
    const disc = page.getByTestId("mnemos-mind-ink-disc");
    await expect(disc).toHaveAttribute("aria-valuetext", "Green, 60%");
    await page.getByTestId("mnemos-mind-ink-default").click();
    expect(await stored(page)).toBeNull();
    await expect(disc).toHaveAttribute("aria-valuetext", "Default");
    await expect(disc).toBeFocused();
    await expect(page.getByTestId("mnemos-mind-ink-default")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("the colour survives a reload, a change of theme and another mind", async ({
    page,
  }) => {
    // The app follows the Mac's appearance, so the theme can change while
    // the mind is shown.
    await page.addInitScript(() => {
      if (window !== window.top) return;
      if (!sessionStorage.getItem("wp87b-booted")) {
        localStorage.setItem("buzz-follow-system", "true");
        sessionStorage.setItem("wp87b-booted", "1");
      }
    });
    await page.emulateMedia({ colorScheme: "dark" });
    const errors = await boot(page, { second: true });
    await drawn(page);
    await page.getByTestId("mnemos-mind-ink-well").click();
    const disc = page.getByTestId("mnemos-mind-ink-disc");
    await disc.focus();
    await page.keyboard.press("Home");
    for (let k = 0; k < 8; k++) await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Escape");
    const chosen = await stored(page);
    expect(chosen).not.toBeNull();
    const words = async () => {
      await page.getByTestId("mnemos-mind-ink-well").click();
      const said = await wordsNow(page);
      await page.keyboard.press("Escape");
      return said;
    };
    const said = await words();
    const swatch = () =>
      page
        .locator(".luca-mnemos-ink-well-disc")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
    const night = await swatch();
    // a reload
    await page.reload();
    await drawn(page);
    expect(await stored(page)).toBe(chosen);
    expect(await words()).toBe(said);
    expect(await swatch()).toBe(night);
    // the theme changes: the frame is made again, in the day's print
    const first = await drawn(page);
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    await expect.poll(() => first.isDetached(), { timeout: 15_000 }).toBe(true);
    await drawn(page);
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveAttribute(
      "data-ink",
      "",
    );
    expect(await stored(page)).toBe(chosen);
    expect(await words()).toBe(said);
    expect(await swatch()).not.toBe(night);
    // another mind on this Mac: the colour is the device's, not the mind's
    await page.getByTestId("mnemos-rail-mind-button").click();
    await page.getByTestId("mnemos-mind-egret").click();
    await expect(page.getByTestId("mnemos-rail-mind-button")).toContainText(
      "Egret",
    );
    await drawn(page);
    expect(await stored(page)).toBe(chosen);
    expect(await words()).toBe(said);
    expect(errors).toEqual([]);
    measure("wp87b-survives", { chosen, said, night });
  });
});

test("drawn in software: the one line, and the way to the Log", async ({
  baseURL,
}) => {
  // Chromium drawing without a graphics card (SwiftShader), as a Mac
  // without one would.
  const browser = await chromium.launch({
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const context = await browser.newContext({
    baseURL,
    deviceScaleFactor: 2,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  try {
    const errors = await boot(page);
    const line = page.getByTestId("mnemos-mind-cannot");
    await expect(line).toHaveText(
      "This Mac can’t draw the mind just now. Everything in it is in the Log.",
      { timeout: 60_000 },
    );
    // The frame is let go: nothing is left drawing or asking.
    await expect(page.getByTestId("mnemos-mind-frame")).toHaveCount(0);
    // Nothing drawn, so the head keeps its ordinary line (WP-87a, 3).
    await expect(page.getByTestId("mnemos-mind-count")).toHaveCount(0);
    await expect(page.getByTestId("place-page-state")).toContainText(
      "memories it can reach",
    );
    await shot(page, "05-cannot-draw-dark");
    await page.getByTestId("mnemos-mind-to-log").click();
    expect(new URLSearchParams(page.url().split("?")[1]).get("room")).toBe(
      "log",
    );
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
});
