/**
 * The frame The mind is drawn in (WP-50, Decided 2, 3 and 5): Mnemos's own
 * page (`public/mnemos-mind/mind/`, copied unchanged), held the way the
 * Ghost lab holds it (`?behind`), and fed only from what the place holds
 * (`mindFeed.ts`). Everything here is the frame, never the picture: its
 * requests answered, its own chrome hidden, its light matched to the
 * app's, a press on a memory heard, and the whole of it let go.
 */
import {
  answerFeed,
  emptyLog,
  type FeedHoldings,
  type FeedLog,
  logLine,
} from "./mindFeed";
import {
  DAY_TRIM,
  gradeOf,
  litBurn,
  litShare,
  type MindInk,
  mixLight,
  type Rgb,
  tieKeep,
  trimOf,
} from "./mindInk";

/** Where the copy is served from, in the browser build and the app alike
 *  (Vite copies `public/` into the bundle). */
export const MIND_PAGE = "/mnemos-mind/mind/index.html?behind";

export type MindState =
  | { kind: "drawing" }
  | { kind: "drawn"; counts: string }
  /** It can't be drawn: no graphics card, no WebGL, or the engine didn't
   *  start. `why` is the engine's own reason, for the record only. */
  | { kind: "cannot"; why: string };

export type { Rgb };

/** The picture's light, from the app's: the floor it prints on (the card
 *  it sits on), the colour light burns, its one colour. `invert` turns the
 *  picture into ink on a light card (see `lightFor`). */
export type MindLight = {
  /** In display (sRGB) values: the renderer adds it after its own encode. */
  floor: Rgb;
  /** In linear light, like the rest of the scene. */
  fire: Rgb;
  pulse: Rgb;
  /** The last pass's per-channel grade, and the factors on the page's own
   *  exposure and bloom: by night [1,1,1], 1 and 1, the page as it is; by
   *  day the grade turns the picture's baked blue so after the flip its mass
   *  lands on the ink, the exposure gives it presence and the bloom is
   *  turned down (`DAY_EXPOSURE`, `DAY_BLOOM`; the grade and the trim for
   *  a choice of ink are `gradeOf` and `trimOf` in mindInk). */
  grade: Rgb;
  exposure: number;
  bloom: number;
  /** By day, the trim the frame's flip ends with (its `saturate`); 1 by
   *  night, where there is no flip. */
  trim: number;
  /** The floor as CSS, for the frame's page and its edge. */
  floorCss: string;
  /** The app's primary and secondary inks as CSS, for the words the page
   *  keeps showing (its regions' names, its recall strip); by day already
   *  turned so the frame's filter lands them on the app's own. */
  primaryCss: string;
  secondaryCss: string;
  invert: boolean;
  /** The open memory's light (WP-87 R1): its dials for this theme
   *  (`openLight`). */
  open: OpenDials;
};

/**
 * Where the app's own things sit over the picture, in the frame's pixels
 * (WP-87a): the reading axis's left and right edges, measured in from the
 * frame's sides (the right one already clear of the Quick Chat button), and
 * the head's box. Boxes only, never words.
 */
export type MindInsets = {
  left: number;
  right: number;
  head: { left: number; top: number; width: number; height: number };
};

export type MindFrameOptions = {
  holdings: () => FeedHoldings | null;
  light: MindLight;
  /** Every memory's id, in the place's reading (to name a cell). */
  ids: () => readonly string[];
  onState: (state: MindState) => void;
  onPick: (id: string) => void;
  onLetGo: () => void;
  /** The memory under the pointer, or none. */
  onHover: (id: string | null) => void;
  /** Whether it starts shown (`MindFrame.setShown`). */
  shown: boolean;
  /** How far the page's recall strip stands above the frame's foot, from
   *  its top edge, or null while it has none (a box, never its words). */
  onFoot?: (fromBottom: number | null) => void;
};

/** The parts of the engine's page this frame reads (`window.__mind`). */
type MindApi = {
  N: number;
  frames: number;
  selected: number;
  hover: number;
  built: unknown;
  byId: (id: string) => number | undefined;
  pick: (x: number, y: number) => number;
  closeRoom: () => void;
};

type FrameWindow = Window &
  typeof globalThis & {
    __mind?: MindApi;
  };

// ── light ────────────────────────────────────────────────────────────

const toLinear = (c: number) =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;

/** A CSS colour as sRGB 0..1 (any form a canvas understands). */
export function srgbOf(css: string, doc: Document = document): Rgb {
  const g = doc.createElement("canvas").getContext("2d");
  if (!g) return [0, 0, 0];
  g.fillStyle = "#000";
  g.fillStyle = css;
  const v = String(g.fillStyle);
  if (v.startsWith("#"))
    return [1, 3, 5].map(
      (k) => Number.parseInt(v.slice(k, k + 2), 16) / 255,
    ) as Rgb;
  const n = v
    .match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number) ?? [0, 0, 0];
  return [n[0] / 255, n[1] / 255, n[2] / 255];
}

const luma = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** CSS `invert(1) hue-rotate(180deg)`, on an sRGB colour. Both halves undo
 *  themselves and commute, so the pair is its own inverse: a colour passed
 *  through it twice comes back. */
export function inkOnPaper([r0, g0, b0]: Rgb): Rgb {
  const [r, g, b] = [1 - r0, 1 - g0, 1 - b0];
  // hue-rotate(180deg): 2A − I, A the luminance projection CSS uses.
  const y = 0.213 * r + 0.715 * g + 0.072 * b;
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  return [clamp(2 * y - r), clamp(2 * y - g), clamp(2 * y - b)];
}

/** What to hand the frame by day for it to land on `c`: its flip is
 *  `invert(1) hue-rotate(180deg) saturate(trim)`, so the trim is undone
 *  first (saturate's own matrix, by its reciprocal, within what can be
 *  shown), then the flip. */
export function printed(c: Rgb, trim = DAY_TRIM): Rgb {
  const y = 0.213 * c[0] + 0.715 * c[1] + 0.072 * c[2];
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  return inkOnPaper(c.map((v) => clamp(y + (v - y) / trim)) as Rgb);
}

const css = ([r, g, b]: Rgb) =>
  `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;

const rgbaOf = (v: string) => {
  const m = v.match(/[\d.]+/g)?.map(Number) ?? [];
  const a = m.length >= 4 ? (m[3] ?? 1) : m.length === 3 ? 1 : 0;
  return { c: [m[0] / 255, m[1] / 255, m[2] / 255] as Rgb, a };
};

/**
 * The card the picture sits on. The shell paints its one card as a layer of
 * its own behind the page (`[data-luca-one-card]`), not on any of the
 * page's ancestors, so that layer's colour is read first; else what's
 * behind the element, composited down to the first opaque layer.
 */
function cardOf(el: Element): Rgb {
  const card = document.querySelector("[data-luca-one-card]");
  if (card) {
    const { c, a } = rgbaOf(getComputedStyle(card).backgroundColor);
    if (a >= 0.99) return c;
  }
  const layers: { c: Rgb; a: number }[] = [];
  for (let at: Element | null = el; at; at = at.parentElement) {
    const layer = rgbaOf(getComputedStyle(at).backgroundColor);
    if (layer.a > 0) layers.push(layer);
    if (layer.a >= 1) break;
  }
  let out: Rgb = [0, 0, 0];
  for (const { c, a } of layers.reverse())
    out = [0, 1, 2].map((k) => out[k] * (1 - a) + c[k] * a) as Rgb;
  return out;
}

export { DAY_TRIM };
/** By day, what the lit parts burn, as the frame is handed it: blue at full
 *  and red equal to green, the line along which the flip prints its bluest
 *  darks, at the depth that set a picked memory furthest from its
 *  neighbours once trimmed (measured, WP-87a ink by day). */
const DAY_FIRE: Rgb = [0.3, 0.3, 1];
/** By day, the picture's presence: ink on paper reads quieter than light on
 *  the dark, so the day print is exposed more. */
const DAY_EXPOSURE = 6;
/** By day, the bloom's share: ink does not glow, and the scatter would lay
 *  a haze between the bodies. */
const DAY_BLOOM = 0.35;
/** The page's bloom when it names none: `Post.finish`'s own default in the
 *  engine (post.js), so a page that leaves it out is scaled from the same. */
export const PAGE_BLOOM = 0.12;

/** The two dials on an open memory's light (WP-87 R1): the read value handed
 *  on to the engine (how far the open memory is thinned to its fine drawing),
 *  and the light left to every other cell while a memory is open. */
export type OpenDials = { read: number; others: number };
/** By night the open memory is thinned to 0.3 of the page's own look-through,
 *  so it reads white and keeps its texture, and the rest keeps 0.6 of its
 *  light, so its ties keep their blue (picked on the R1 sheet, Dec 10). */
export const NIGHT_OPEN: OpenDials = { read: 0.3, others: 0.6 };
/** By day the open memory is not thinned at all, so it prints the darkest,
 *  densest cell, and the rest keeps 0.35 of its light, which keeps the ties'
 *  texture (picked on the R1 day sheet, Dec 10). */
export const DAY_OPEN: OpenDials = { read: 0, others: 0.35 };

/**
 * One cell as the engine is handed it, given the dials: its read value
 * times `read`; and while a memory is open, its glow and flash times
 * `1 − (1 − read)(1 − others)`, so the memory being read keeps its light
 * and the rest has `others` of theirs, easing between as the read value
 * does (the page eases it as a memory opens and closes). Pure: the cell's
 * values in, the three handed on out.
 *
 * Keyed on the read value and on whether a memory is open, it cannot tell
 * a memory's ties from the rest of the mind: they are quieted with it.
 */
export function openLight(
  glow: number,
  flash: number,
  read: number,
  open: boolean,
  dials: OpenDials,
): [number, number, number] {
  const keep = open ? 1 - (1 - read) * (1 - dials.others) : 1;
  return [glow * keep, flash * keep, read * dials.read];
}

/** The place's own colours, as the picture takes its light from them, all
 *  sRGB: the card it sits on, the page's ink, the place's blue, its second
 *  ink. Read once for a frame (they change only with the app's look, which
 *  makes the frame again). */
export type PlaceColours = { card: Rgb; text: Rgb; blue: Rgb; second: Rgb };

export function coloursOf(host: HTMLElement): PlaceColours {
  const style = getComputedStyle(host);
  const text = srgbOf(style.color);
  const signal = style.getPropertyValue("--mn-signal").trim();
  const muted = style.getPropertyValue("--mn-ink-muted").trim();
  return {
    card: cardOf(host),
    text,
    blue: srgbOf(signal ? `hsl(${signal})` : "#6d93c9"),
    second: muted ? srgbOf(`hsl(${muted})`) : text,
  };
}

/** Whether the app's card is light, so the picture is printed as ink. */
export const isDay = (colours: Pick<PlaceColours, "card">) =>
  luma(colours.card) > 0.5;

/**
 * The app's light, as the picture takes it (the lab's `mindLight`): the
 * card as its floor, the page's ink as the colour light burns, the place's
 * signal blue as its one colour. By night that is all of it. By day the
 * renderer can only add light to its floor (its last pass is
 * `floor + (1 − floor) × light`), so on a light card it would draw almost
 * nothing; instead it is drawn in the night colours that, turned to ink on
 * paper (`printed`: the frame's CSS filter, flip and trim), land on the
 * card and the ink; its lit parts burn blue (`DAY_FIRE`).
 *
 * For a choice of ink on the place's colours; pure, so a knob moving
 * recomputes only this.
 */
export function lightFor(
  { card, text, blue, second }: PlaceColours,
  ink: MindInk | null = null,
): MindLight {
  const invert = isDay({ card });
  const linear = (c: Rgb) => c.map(toLinear) as Rgb;
  // The mind's ink (WP-87b): by night the mass takes the colour; by day the
  // ink takes a cast of it, the grade moving from the day's own toward the
  // colour's and the trim easing off. The lit parts are whatever the mass
  // is not: the place's blue while the mass is ink, the page's ink once it
  // has colour.
  const trim = trimOf(ink, invert);
  const grade = gradeOf(ink, invert);
  const [floor, fire, pulse, secondary] = invert
    ? [
        printed(card, trim),
        printed(text, trim),
        printed(blue, trim),
        printed(second, trim),
      ]
    : [card, text, blue, second];
  // By night a lit part in the place's blue burns as light as one in the
  // page's ink, and still blue (`litBurn`), so an open memory keeps
  // Default's lightness.
  const nightLit = (c: Rgb) => litBurn(c, linear(text));
  const lit: Rgb = !invert
    ? ink
      ? nightLit(mixLight(linear(blue), linear(text), litShare(ink.a)))
      : linear(fire)
    : ink
      ? mixLight(linear(DAY_FIRE), linear(fire), litShare(ink.a))
      : linear(DAY_FIRE);
  // The grade multiplies all the last pass draws, so what is handed in at
  // its own colour (what a lit part burns, the blue of a pulse) is handed
  // in divided by it, to land where it says.
  const graded = (c: Rgb) => c.map((v, k) => v / grade[k]) as Rgb;
  return {
    floor,
    // By night the lit parts burn the page's ink, white among the blue; by
    // day the mass is the ink, so they burn blue: the picked memory, and the
    // memories a recall gathers, in the second ink.
    fire: graded(lit),
    pulse: graded(linear(pulse)),
    grade,
    exposure: invert ? DAY_EXPOSURE : 1,
    bloom: invert ? DAY_BLOOM : 1,
    trim,
    floorCss: css(floor),
    primaryCss: css(invert ? printed(text, trim) : text),
    secondaryCss: css(secondary),
    invert,
    // By night with a colour the ties keep what burns as Default's do
    // (`tieKeep`), so the open memory stands as far above them.
    open: invert
      ? DAY_OPEN
      : ink
        ? {
            read: NIGHT_OPEN.read,
            others: tieKeep(lit, grade, linear(text), NIGHT_OPEN.others),
          }
        : NIGHT_OPEN,
  };
}

// ── the frame ────────────────────────────────────────────────────────

/** How long the frame may take to start its page before the place says
 *  it can't be drawn. */
const START_MS = 60_000;

/** How long after the first picture the regions' names arrive (WP-87a,
 *  Decided 4); with Reduce Motion, at once. */
export const NAMES_AFTER_MS = 400;

/** The look the place gives the page: its own chrome hidden (the lab's
 *  list), but for its recall track, docked along the pane's foot as one
 *  strip (WP-51, Decided 6; WP-87a, Decided 5: the times recall gathered
 *  several memories at once, from the log the place hands it; the page
 *  shows it only when there are some), and its regions' names, in the
 *  app's caption type and primary ink, name at 500 and count at 400, as a
 *  map sets names and figures, haloed in the floor's colour as a map's
 *  names are in the paper's (WP-87a, Decided 4, as ruled), and by day cased
 *  in it as well (ink by day). Its own top block
 *  is kept, unseen, at the app's head's box (`placeCss`), so the page sets
 *  no name under the head. Its reading room is laid out but never seen
 *  (opening a memory its own way draws that memory finely, where the room
 *  leaves space); the app's type for the controls left (its way back to
 *  the middle raised above the strip), and an edge that melts into the card. The page's own world is in pixels, so these are
 *  too. */
function dress(doc: Document, light: MindLight) {
  const floor = "var(--floor)";
  const halo = `0 0 2px ${floor},0 0 4px ${floor},0 0 6px ${floor}`;
  // By day the regions' names are knocked out of the ink as a printed map's
  // are: a solid casing in the paper's colour under the letters (half the
  // stroke shows outside each glyph), with only the soft outer halo left.
  const regions = light.invert
    ? `text-shadow:0 0 4px ${floor},0 0 6px ${floor}}
.region .nm,.region .ct{-webkit-text-stroke:2px ${floor};paint-order:stroke fill}`
    : `text-shadow:${halo}}`;
  const style = doc.createElement("style");
  style.dataset.polyphonic = "mind";
  style.textContent = `html,body{background:${floor};overflow:hidden}
:root{--sans:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;--display:var(--sans);--own:var(--sans);--house:var(--sans)}
.hero > .ui:not(.recenter):not(.top):not(.foot),#full,.paper,#loading,.aside{display:none !important}
.hero > .ui.top{display:block !important;visibility:hidden !important;pointer-events:none !important;left:var(--app-head-left,0px);top:var(--app-head-top,0px);width:var(--app-head-width,0px);height:var(--app-head-height,0px);margin:0;overflow:hidden}
.hero > .ui.foot{display:block !important;left:var(--app-left,30px);right:var(--app-right,30px);bottom:20px;max-width:none;text-shadow:${halo}}
.hero > .ui.foot > :not(#recall){display:none !important}
#recall{display:flex;flex-wrap:wrap;align-items:baseline;column-gap:16px;margin-top:0;transition:opacity .16s linear}
#recall[hidden]{display:none}
@media (prefers-reduced-motion:reduce){#recall{transition:none}}
#r-label{order:0;font:400 12px/16px var(--sans);letter-spacing:0;color:var(--app-ink-2);white-space:nowrap}
#r-cap{order:1;margin:0 0 0 auto;min-height:0;font:400 12px/16px var(--sans);color:var(--app-ink-2);font-variant-numeric:tabular-nums;white-space:nowrap}
#r-track{order:2;flex:1 0 100%;width:auto;max-width:none;height:44px;margin-top:8px}
#r-axis{top:26px;height:18px;font:400 11px/1 var(--mono);font-variant-numeric:tabular-nums lining-nums}
#r-axis span{top:6px}
#regions{opacity:0;visibility:hidden}
.region{gap:6px;padding:0 8px;font:500 11px/26px var(--sans);letter-spacing:.01em;color:var(--app-ink-1);${regions}
.region.on{opacity:1}
.region.on:hover,.region.on:focus-visible{background:none}
.region .ct{font:inherit;font-weight:400;color:var(--app-ink-1);font-variant-numeric:tabular-nums}
.region .wd{font:inherit;color:var(--app-ink-2);font-variant-numeric:tabular-nums}
#room{visibility:hidden !important;pointer-events:none !important}
.hero::before{content:"";position:absolute;inset:0;pointer-events:none;box-shadow:inset 0 0 28px 26px ${floor}}
.recenter{background:none;-webkit-backdrop-filter:none;backdrop-filter:none;font-family:var(--sans)}
.hero:has(#recall:not([hidden])) .recenter{bottom:104px}`;
  const inks = doc.createElement("style");
  inks.dataset.polyphonic = "mind-inks";
  inks.textContent = inkCss(light);
  const place = doc.createElement("style");
  place.dataset.polyphonic = "mind-place";
  doc.head.append(style, inks, place);
  return { inks, place };
}

/** The page's floor and its two inks, as its look reads them: they move
 *  with the trim, so a change of ink sets them in the same frame as the
 *  light (`MindFrame.setLight`). */
export function inkCss(light: MindLight) {
  return `:root{--floor:${light.floorCss};--app-ink-1:${light.primaryCss};--app-ink-2:${light.secondaryCss}}`;
}

/** The part of the page's look that follows the app: where its head and
 *  reading axis sit over the picture, and whether the names have arrived. */
export function placeCss(
  insets: MindInsets | null,
  named: boolean,
  quiet = false,
) {
  const px = (n: number) => `${Math.round(n)}px`;
  const at = insets
    ? `:root{--app-left:${px(insets.left)};--app-right:${px(insets.right)};--app-head-left:${px(insets.head.left)};--app-head-top:${px(insets.head.top)};--app-head-width:${px(insets.head.width)};--app-head-height:${px(insets.head.height)}}`
    : "";
  const names = named
    ? "#regions{opacity:1;visibility:visible;transition:opacity .5s cubic-bezier(.2,.7,.2,1)}"
    : "";
  // A memory picked that needs the strip's room (narrow panes): the strip
  // fades out over 160ms, and back when it is let go; at once with Reduce
  // Motion (WP-87a, as ruled).
  const strip = quiet
    ? "#recall{opacity:0;visibility:hidden;transition:opacity .16s linear,visibility 0s linear .16s}@media (prefers-reduced-motion:reduce){#recall{transition:none}}"
    : "";
  return at + names + strip;
}

/**
 * The page's renderer given the app's light: the same modules its page
 * runs (one copy per frame, imported in its own realm), wrapped so every
 * frame it draws is printed on the app's card, in its ink and blue.
 * Reduce Motion: the engine turns nothing and walks nothing; held to one
 * print of its grain, the picture is still. The light is read at every
 * pass, so a change of ink shows on the next frame drawn.
 */
async function giveLight(
  win: FrameWindow,
  lightNow: () => MindLight,
  shows: (light: MindLight) => void,
) {
  const load = (path: string) =>
    new win.Function(
      `return import(${JSON.stringify(new URL(path, win.location.href).href)})`,
    )() as Promise<Record<string, { prototype: Record<string, unknown> }>>;
  const [post, tissue] = await Promise.all([
    load("../engine/post.js"),
    load("../engine/tissue.js"),
  ]);
  const Post = post.Post?.prototype;
  const Tissue = tissue.Tissue?.prototype;
  if (!Post || !Tissue) throw new Error("the renderer isn't the one copied");
  const calm = win.matchMedia("(prefers-reduced-motion: reduce)");
  const finish = Post.finish as (o?: object, seed?: number) => void;
  const draw = Tissue.draw as (into: unknown, o?: object) => void;
  const cell = Tissue.cell as (
    i: number,
    glow: number,
    flash: number,
    pulse: number,
    read: number,
  ) => void;
  // Whether the page has a memory open: its own `__mind`, set once its
  // script has run (before that, nothing is open).
  const pageMind = win as unknown as { __mind?: { selected: number } };
  Post.finish = function (this: unknown, o: object = {}, seed?: number) {
    const page = o as { exposure?: number; bloom?: number };
    const light = lightNow();
    // The one place a light becomes visible: the frame's trim and the
    // page's inks are set for the light being drawn, in this same frame.
    shows(light);
    return finish.call(
      this,
      {
        ...o,
        exposure: (page.exposure ?? 1) * light.exposure,
        bloom: (page.bloom ?? PAGE_BLOOM) * light.bloom,
        floor: light.floor,
        grade: light.grade,
      },
      calm.matches ? 1 : seed,
    );
  };
  // Every cell the page hands the engine, the whole mind's and a fine
  // drawing's alike, takes the open memory's light (`openLight`).
  Tissue.cell = function (
    this: unknown,
    i: number,
    glow: number,
    flash: number,
    pulse: number,
    read: number,
  ) {
    const [g, f, r] = openLight(
      glow,
      flash,
      read,
      (pageMind.__mind?.selected ?? -1) >= 0,
      lightNow().open,
    );
    return cell.call(this, i, g, f, pulse, r);
  };
  Tissue.draw = function (this: unknown, into: unknown, o: object = {}) {
    const light = lightNow();
    return draw.call(this, into, {
      ...o,
      fire: light.fire,
      pulse: light.pulse,
    });
  };
}

/** A constructor that refuses: the frame reaches nothing but its feed. */
function refusing(win: FrameWindow) {
  return function Refused() {
    throw new win.DOMException(
      "Nothing is reached from here.",
      "SecurityError",
    );
  };
}

/**
 * Answers every request the page makes with `fetch` from the feed, and
 * takes away every other way it could reach out. Installed on the page's
 * own window before its script runs (`MindFrame.catchStart`).
 */
function installFeed(
  win: FrameWindow,
  root: URL,
  holdings: () => FeedHoldings | null,
  hold: () => Promise<void> | null,
  log: FeedLog,
  onLog: () => void,
) {
  const feed = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new win.Request(input, init);
    // Not shown, it asks nothing: what it asks waits until it is.
    const waiting = hold();
    if (waiting) await waiting;
    const answer = await answerFeed(
      new URL(request.url),
      request.method,
      root,
      holdings(),
    );
    log[answer.kind][answer.answered] += 1;
    onLog();
    return new win.Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  };
  const fix = (target: object, name: string, value: unknown) =>
    Object.defineProperty(target, name, {
      configurable: false,
      value,
      writable: false,
    });
  fix(win, "fetch", feed);
  for (const name of ["XMLHttpRequest", "WebSocket", "EventSource"])
    fix(win, name, refusing(win));
  fix(win.navigator, "sendBeacon", () => false);
}

// ── nothing kept ─────────────────────────────────────────────────────

/** A `Storage` that lives in memory and dies with the frame. */
export function memoryStorage() {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(String(key)) ?? null,
    setItem: (key: string, value: string) => {
      items.set(String(key), String(value));
    },
    removeItem: (key: string) => {
      items.delete(String(key));
    },
    clear: () => items.clear(),
  };
}

/** The page's drawing-keeper (`mind/keep.js`) as a worker that keeps
 *  nothing. What the page hands it is let go, as the page means it to be
 *  (moved, not copied, so the page holds none of it after). */
function keeperOfNothing(win: FrameWindow) {
  return {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    postMessage(
      _message: unknown,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ) {
      const moved = Array.isArray(transfer) ? transfer : transfer?.transfer;
      if (!moved?.length) return;
      try {
        win.structuredClone(moved, { transfer: moved });
      } catch {
        // Nothing to let go.
      }
    },
    terminate() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  };
}

/**
 * Nothing of a mind is left in the app (WP-50 review, 1): the page's local
 * and session storage are in memory and go with the frame; IndexedDB,
 * caches and cookies refuse (the page draws without them, as it does in a
 * private window); its drawing-keeper keeps nothing. Installed with the
 * feed, before the page's script runs.
 */
function keepNothing(win: FrameWindow, doc: Document) {
  const own = (target: object, name: string, value: unknown) =>
    Object.defineProperty(target, name, {
      configurable: false,
      get: () => value,
    });
  const refuse = () => {
    throw new win.DOMException("Nothing is kept from here.", "SecurityError");
  };
  own(win, "localStorage", memoryStorage());
  own(win, "sessionStorage", memoryStorage());
  own(win, "indexedDB", {
    open: refuse,
    deleteDatabase: refuse,
    databases: () => Promise.resolve([]),
    cmp: refuse,
  });
  own(win, "caches", {
    open: () =>
      Promise.reject(
        new win.DOMException("Nothing is kept from here.", "SecurityError"),
      ),
    has: () => Promise.resolve(false),
    keys: () => Promise.resolve([]),
    match: () => Promise.resolve(undefined),
    delete: () => Promise.resolve(false),
  });
  Object.defineProperty(doc, "cookie", {
    configurable: false,
    get: () => "",
    set: () => {},
  });
  const RealWorker = win.Worker;
  function Worker(url: string | URL, options?: WorkerOptions) {
    const where = new URL(String(url), win.location.href);
    if (where.pathname.endsWith("/mind/keep.js")) return keeperOfNothing(win);
    return new RealWorker(url, options);
  }
  Object.defineProperty(win, "Worker", {
    configurable: false,
    value: Worker,
    writable: false,
  });
}

/**
 * One frame, from mounting to letting go. Its life is the room's: built
 * when The mind is first shown, paused (not torn down) while another
 * section is (`setShown`), destroyed only when the room goes.
 */
export class MindFrame {
  readonly frame: HTMLIFrameElement;
  readonly log: FeedLog = emptyLog();
  /** When it was asked for, and when its first picture was drawn. */
  readonly startedAt = performance.now();
  firstPictureAt: number | null = null;
  /** Whether the feed was on the page's window before its script ran. */
  fedInTime: boolean | null = null;
  private state: MindState = { kind: "drawing" };
  private win: FrameWindow | null = null;
  private api: MindApi | null = null;
  private ids: string[] = [];
  private built: unknown = null;
  private want: string | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private undo: (() => void)[] = [];
  private gone = false;
  /** Not shown: it draws nothing and asks nothing (`setShown`). */
  private paused: boolean;
  /** Its frame requests, held while it isn't shown. */
  private parked = new Map<number, FrameRequestCallback>();
  private nextParked = -1;
  private realFrame: ((run: FrameRequestCallback) => number) | null = null;
  /** Its requests to the feed, held while it isn't shown. */
  private held: (() => void)[] = [];
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  /** The page's look that follows the app (`placeCss`). */
  private placeStyle: HTMLStyleElement | null = null;
  /** The page's floor and inks (`inkCss`). */
  private inkStyle: HTMLStyleElement | null = null;
  /** The light its passes read at every call (`setLight`). */
  private light: MindLight;
  /** The light whose trim and inks are on the frame now. */
  private shown: MindLight;
  private revealFrame = 0;
  private insets: MindInsets | null = null;
  private named = false;
  private stripQuiet = false;

  private readonly options: MindFrameOptions;

  constructor(host: HTMLElement, options: MindFrameOptions) {
    this.options = options;
    this.light = options.light;
    this.shown = options.light;
    this.paused = !options.shown;
    const frame = document.createElement("iframe");
    frame.className = "luca-mnemos-mind-frame";
    frame.title = "The mind: every memory a cell, every link a fibre";
    frame.tabIndex = -1;
    frame.dataset.testid = "mnemos-mind-frame";
    frame.dataset.feed = logLine(this.log);
    if (options.light.invert) {
      frame.dataset.ink = "";
      frame.style.setProperty("--mind-trim", String(options.light.trim));
    }
    this.frame = frame;
    host.append(frame);
    const onMessage = (event: MessageEvent) => this.heard(event);
    window.addEventListener("message", onMessage);
    this.undo.push(() => window.removeEventListener("message", onMessage));
    frame.dataset.shown = String(options.shown);
    frame.src = MIND_PAGE;
    this.catchStart(frame.contentDocument);
    this.armStart();
  }

  /**
   * Shown, or not (Decided 5): not shown, it stops drawing (its frame
   * requests wait) and stops asking (its page is told it's hidden, and what
   * it asks the feed waits), and lets go of nothing, so it comes back as it
   * was, at once.
   */
  setShown(shown: boolean) {
    if (this.gone || shown === !this.paused) return;
    this.paused = !shown;
    this.frame.dataset.shown = String(shown);
    const win = this.win;
    if (win) win.document.dispatchEvent(new win.Event("visibilitychange"));
    if (!shown) {
      if (this.startTimer) clearTimeout(this.startTimer);
      this.startTimer = null;
      return;
    }
    const run = this.realFrame;
    if (run) for (const waiting of this.parked.values()) run(waiting);
    this.parked.clear();
    this.letAsk();
    if (this.state.kind === "drawing") this.armStart();
    this.apply();
  }

  /** Where the app's head and reading axis sit over the picture, in the
   *  frame's own pixels (WP-87a, Decided 4 and 5). */
  place(insets: MindInsets) {
    this.insets = insets;
    this.restyle();
  }

  /** The recall strip yields its room to a memory picked (narrow panes). */
  quiet(on: boolean) {
    if (this.stripQuiet === on) return;
    this.stripQuiet = on;
    this.restyle();
  }

  private restyle() {
    if (this.gone || !this.placeStyle) return;
    const text = placeCss(this.insets, this.named, this.stripQuiet);
    if (this.placeStyle.textContent !== text)
      this.placeStyle.textContent = text;
  }

  /** What's shown: the memory picked, or the whole mind. */
  show(id: string | null) {
    this.want = id;
    this.apply();
  }

  /** Lets go of everything: the frame, its drawing on the graphics card,
   *  its workers and timers, and what it was given. */
  destroy() {
    if (this.gone) return;
    this.gone = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (this.startTimer) clearTimeout(this.startTimer);
    this.parked.clear();
    // What it was asking is answered with nothing: it has gone.
    this.letAsk();
    for (const undo of this.undo.splice(0)) undo();
    try {
      const canvas = this.win?.document.getElementById("mind") as
        | HTMLCanvasElement
        | null
        | undefined;
      const gl = canvas?.getContext("webgl2");
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // Already gone with its window.
    }
    if (this.revealFrame) cancelAnimationFrame(this.revealFrame);
    this.revealFrame = 0;
    this.win = null;
    this.api = null;
    this.placeStyle = null;
    this.inkStyle = null;
    this.frame.remove();
  }

  /**
   * A change of ink, on the living frame (WP-87b, decision 10 as ruled):
   * never a new frame. It sets only the light the passes read (the last
   * one set wins); the passes put the frame's trim and the page's inks with
   * the light they draw (`shows`). Shown, the page's own reveal is posted
   * with no hash, at most once an animation frame: it only stirs the page
   * so it draws (a hash would open the memory again and run its light
   * along its ties). Not shown, the light waits for its next draw.
   */
  setLight(light: MindLight) {
    if (this.gone) return;
    this.light = light;
    if (this.paused || this.revealFrame) return;
    this.revealFrame = requestAnimationFrame(() => {
      this.revealFrame = 0;
      if (!this.gone && !this.paused)
        this.win?.postMessage({ mnemos: "reveal" }, "/");
    });
  }

  /** The frame's trim and the page's inks for the light being drawn, set
   *  only when they change. */
  private shows(light: MindLight) {
    if (this.gone || light === this.shown) return;
    const was = this.shown;
    this.shown = light;
    if (light.invert && light.trim !== was.trim)
      this.frame.style.setProperty("--mind-trim", String(light.trim));
    const text = inkCss(light);
    if (this.inkStyle && this.inkStyle.textContent !== text)
      this.inkStyle.textContent = text;
  }

  /** The page has a minute to draw its first picture, counted while it's
   *  shown. */
  private armStart() {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (!this.gone && !this.paused && this.state.kind === "drawing")
        this.cannot("it didn't start in time");
    }, START_MS);
  }

  private letAsk() {
    for (const go of this.held.splice(0)) go();
  }

  private hold(): Promise<void> | null {
    if (!this.paused || this.gone) return null;
    return new Promise((go) => this.held.push(go));
  }

  /** Its frame requests and its sense of being seen, as the frame gives
   *  them: while it isn't shown, frames wait and the page is hidden. */
  private pace(win: FrameWindow, doc: Document) {
    const request = win.requestAnimationFrame.bind(win);
    const cancel = win.cancelAnimationFrame.bind(win);
    this.realFrame = request;
    Object.defineProperty(win, "requestAnimationFrame", {
      configurable: false,
      writable: false,
      value: (run: FrameRequestCallback) => {
        if (!this.paused) return request(run);
        const id = this.nextParked--;
        this.parked.set(id, run);
        return id;
      },
    });
    Object.defineProperty(win, "cancelAnimationFrame", {
      configurable: false,
      writable: false,
      value: (id: number) => {
        if (id < 0) this.parked.delete(id);
        else cancel(id);
      },
    });
    const proto = win.Document.prototype;
    const hidden = Object.getOwnPropertyDescriptor(proto, "hidden")?.get;
    const state = Object.getOwnPropertyDescriptor(
      proto,
      "visibilityState",
    )?.get;
    Object.defineProperty(doc, "hidden", {
      configurable: false,
      get: () => this.paused || Boolean(hidden?.call(doc)),
    });
    Object.defineProperty(doc, "visibilityState", {
      configurable: false,
      get: () => (this.paused ? "hidden" : (state?.call(doc) ?? "visible")),
    });
  }

  private later(run: () => void, ms: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.gone) run();
    }, ms);
    this.timers.add(timer);
  }

  private setState(state: MindState) {
    if (this.gone) return;
    this.state = state;
    this.options.onState(state);
  }

  private cannot(why: string) {
    if (this.state.kind === "cannot") return;
    this.setState({ kind: "cannot", why });
  }

  /**
   * The page's own window exists from the moment its address commits, before
   * its script runs (a module runs once the page is parsed, and asks for
   * its memory only after its fonts and glyphs are made). It is caught here,
   * a task at a time, and fed before it can ask.
   */
  private catchStart(blank: Document | null) {
    const channel = new MessageChannel();
    const until = performance.now() + START_MS;
    const look = () => {
      if (this.gone) return;
      const doc = this.frame.contentDocument;
      const win = this.frame.contentWindow as FrameWindow | null;
      if (doc && win && doc !== blank && win.location.href !== "about:blank") {
        channel.port1.close();
        this.started(win, doc);
        return;
      }
      if (performance.now() > until) {
        channel.port1.close();
        return;
      }
      channel.port2.postMessage(0);
    };
    channel.port1.onmessage = look;
    this.undo.push(() => channel.port1.close());
    look();
  }

  private started(win: FrameWindow, doc: Document) {
    this.win = win;
    this.fedInTime = doc.readyState === "loading";
    const root = new URL("../", win.location.href);
    const holdings = () => (this.gone ? null : this.options.holdings());
    installFeed(
      win,
      root,
      holdings,
      () => this.hold(),
      this.log,
      () => {
        this.frame.dataset.feed = logLine(this.log);
      },
    );
    keepNothing(win, doc);
    this.pace(win, doc);
    // Its own refusals (no graphics card, no WebGL, nothing to draw) end
    // its script: they are the place's one line, not the console's.
    const onError = (event: ErrorEvent | PromiseRejectionEvent) => {
      event.preventDefault();
      if (!this.api) {
        const why =
          event instanceof win.ErrorEvent
            ? event.message
            : String((event as PromiseRejectionEvent).reason);
        this.cannot(why);
      }
    };
    win.addEventListener("error", onError);
    win.addEventListener("unhandledrejection", onError);
    // Dressed as soon as its head is parsed, before anything is laid out:
    // its own words never show, so their faces are never asked for.
    const dressed = () => {
      const { inks, place } = dress(doc, this.shown);
      this.inkStyle = inks;
      this.placeStyle = place;
      this.restyle();
    };
    if (doc.head) dressed();
    else {
      const observer = new win.MutationObserver(() => {
        if (!doc.head) return;
        observer.disconnect();
        dressed();
      });
      observer.observe(doc, { childList: true, subtree: true });
    }
    doc.addEventListener(
      "DOMContentLoaded",
      () => {
        if (this.gone) return;
        giveLight(
          win,
          () => this.light,
          (light) => this.shows(light),
        ).catch(() => {
          // The picture keeps its own light.
        });
        win.postMessage({ mnemos: "reveal" }, "/");
        this.bind(win);
        this.watch(win);
      },
      { once: true },
    );
  }

  /** The page's own word that it can't draw (it says it to its host). */
  private heard(event: MessageEvent) {
    if (!this.win || event.source !== this.win) return;
    const what = (event.data as { mnemos?: string } | null)?.mnemos;
    if (what === "cannot") this.cannot("the page said it can't draw");
  }

  /** Watched until it has drawn its first picture; then its count line,
   *  as the page itself sets it. */
  private watch(win: FrameWindow) {
    const poll = () => {
      const api = win.__mind;
      if (api && api.frames > 0) {
        this.api = api;
        this.firstPictureAt = performance.now();
        this.frame.dataset.drawn = "";
        this.frame.dataset.firstPictureMs = String(
          Math.round(this.firstPictureAt - this.startedAt),
        );
        this.frame.dataset.fedInTime = String(this.fedInTime);
        const counts = win.document.getElementById("who-sub");
        const say = () =>
          this.setState({
            kind: "drawn",
            counts: counts?.textContent?.trim() ?? "",
          });
        if (counts) {
          const observer = new win.MutationObserver(say);
          observer.observe(counts, {
            childList: true,
            characterData: true,
            subtree: true,
          });
          this.undo.push(() => observer.disconnect());
        }
        say();
        this.apply();
        this.watchContext(win);
        this.watchFoot(win);
        // The regions' names arrive a moment after the picture does.
        const calm = win.matchMedia("(prefers-reduced-motion: reduce)").matches;
        this.later(
          () => {
            this.named = true;
            this.restyle();
          },
          calm ? 0 : NAMES_AFTER_MS,
        );
        return;
      }
      if (this.state.kind !== "cannot") this.later(poll, 100);
    };
    poll();
  }

  /** Where the recall strip's top stands above the foot, told whenever
   *  it shows, goes or changes size: a memory picked keeps above it. */
  private watchFoot(win: FrameWindow) {
    const tell = this.options.onFoot;
    const strip = win.document.getElementById("recall");
    if (!tell || !strip) return;
    const say = () => {
      const r = strip.getBoundingClientRect();
      tell(strip.hidden || !r.height ? null : win.innerHeight - r.top);
    };
    const watcher = new win.ResizeObserver(say);
    watcher.observe(strip);
    this.undo.push(() => watcher.disconnect());
    say();
  }

  /** The graphics card let the drawing go and didn't give it back. */
  private watchContext(win: FrameWindow) {
    const canvas = win.document.getElementById("mind");
    if (!canvas) return;
    let lost: ReturnType<typeof setTimeout> | null = null;
    const onLost = () => {
      if (this.gone) return;
      lost = setTimeout(() => {
        if (!this.gone) this.cannot("the graphics card let it go");
      }, 6_000);
      this.timers.add(lost);
    };
    const onBack = () => {
      if (lost) clearTimeout(lost);
    };
    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onBack);
    this.undo.push(() => {
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onBack);
    });
  }

  /** Which memory each cell is, as the engine placed them. */
  private idOf(index: number): string | null {
    const api = this.api;
    if (!api) return null;
    if (api.built !== this.built) {
      this.built = api.built;
      this.ids = [];
      for (const id of this.options.ids()) {
        const i = api.byId(id);
        if (i !== undefined) this.ids[i] = id;
      }
    }
    return this.ids[index] ?? null;
  }

  /** The engine shown what's wanted: the memory marked, its own way (as the
   *  log's "See it in the mind" asks), or the whole mind. */
  private apply() {
    const api = this.api;
    const win = this.win;
    if (!api || !win) return;
    const want = this.want ? (api.byId(this.want) ?? -1) : -1;
    if (want >= 0 && api.selected !== want)
      win.postMessage(
        {
          mnemos: "reveal",
          hash: `#memory/${encodeURIComponent(this.want ?? "")}`,
        },
        "/",
      );
    else if (want < 0 && api.selected >= 0) api.closeRoom();
  }

  /** A press on a cell picks its memory (as the engine tells a press from
   *  a turn: under six pixels and half a second); Escape lets it go. */
  private bind(win: FrameWindow) {
    let down: { x: number; y: number; t: number } | null = null;
    win.addEventListener("pointerdown", (e) => {
      down =
        e.button === 0
          ? { x: e.clientX, y: e.clientY, t: performance.now() }
          : null;
    });
    win.addEventListener("pointerup", (e) => {
      const d = down;
      down = null;
      const api = this.api;
      if (!api || !d) return;
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= 6) return;
      if (performance.now() - d.t >= 450) return;
      if (!(e.target as Element | null)?.closest?.("canvas")) return;
      const id = this.idOf(api.pick(e.clientX, e.clientY));
      if (id) this.options.onPick(id);
    });
    // The memory under the pointer, as the engine has found it (it looks
    // on the same move, so it's read a frame later).
    let named: string | null = null;
    let looking = 0;
    const name = () => {
      looking = 0;
      const api = this.api;
      if (!api || this.gone) return;
      const id = api.hover >= 0 ? this.idOf(api.hover) : null;
      if (id === named) return;
      named = id;
      this.options.onHover(id);
    };
    const look = () => {
      if (!looking) looking = requestAnimationFrame(name);
    };
    win.addEventListener("pointermove", look);
    win.document.documentElement.addEventListener("pointerleave", look);
    this.undo.push(() => cancelAnimationFrame(looking));
    win.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (this.want) this.options.onLetGo();
      },
      true,
    );
  }
}
