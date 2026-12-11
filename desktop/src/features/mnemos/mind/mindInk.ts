/**
 * The mind's ink (WP-87b): one colour as the air around every memory. A
 * choice is a hue and an amount and nothing else; no choice is Default, the
 * picture exactly as the page draws it. This module turns a choice into the
 * picture's light: the last pass's grade, the day trim, and what the lit
 * parts burn. It reads the device's choice; it names no mind.
 */

/** A colour as three channels, 0 to 1. */
export type Rgb = [number, number, number];

/** A choice: hue in degrees (OKLCH), amount 0 to 1. */
export type MindInk = { h: number; a: number };

/** Where the device keeps its choice, as `{"h": number, "a": number}`. */
export const INK_KEY = "luca-mind-ink";

/** The device's choice, or null for Default: anything that does not parse
 *  as exactly a hue and an amount is Default. */
export function readInk(
  store: Pick<Storage, "getItem"> | null = safeStore(),
): MindInk | null {
  try {
    const raw = store?.getItem(INK_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return null;
    const { h, a } = v as Record<string, unknown>;
    if (typeof h !== "number" || typeof a !== "number") return null;
    if (!Number.isFinite(h) || !Number.isFinite(a)) return null;
    return {
      h: h >= 0 && h < 360 ? h : ((h % 360) + 360) % 360,
      a: Math.max(0, Math.min(1, a)),
    };
  } catch {
    return null;
  }
}

/** Keeps the device's choice, or forgets it (Default): only the hue and the
 *  amount, rounded, never anything of a mind. Called when a choice lands
 *  (the knob let go, a key step), never during a drag. */
export function writeInk(
  ink: MindInk | null,
  store: Pick<Storage, "setItem" | "removeItem"> | null = safeStore(),
) {
  try {
    if (!ink) store?.removeItem(INK_KEY);
    else
      store?.setItem(
        INK_KEY,
        JSON.stringify({
          h: Math.round((((ink.h % 360) + 360) % 360) * 10) / 10,
          a: Math.round(Math.max(0, Math.min(1, ink.a)) * 1000) / 1000,
        }),
      );
  } catch {
    // a store that refuses (private, full) keeps the choice for this visit only
  }
}

function safeStore(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

// ── colour ──────────────────────────────────────────────────────────

const M1 = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
const M2 = [
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.808675766],
];
const M2_INV = [
  [1, 0.3963377774, 0.2158037573],
  [1, -0.1055613458, -0.0638541728],
  [1, -0.0894841775, -1.291485548],
];
const M1_INV = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.707614701],
];
const mul = (m: number[][], v: Rgb): Rgb =>
  m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]) as Rgb;

/** Linear sRGB to OKLab. */
export const oklab = (c: Rgb): Rgb => mul(M2, mul(M1, c).map(Math.cbrt) as Rgb);
/** OKLab to linear sRGB. */
export const fromOklab = (l: Rgb): Rgb =>
  mul(M1_INV, mul(M2_INV, l).map((v) => v * v * v) as Rgb);
const luminance = (c: Rgb) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Two linear colours mixed through OKLab, the way light mixes. */
export function mixLight(from: Rgb, to: Rgb, t: number): Rgb {
  const a = oklab(from);
  const b = oklab(to);
  return fromOklab(a.map((v, k) => v + (b[k] - v) * t) as Rgb).map((v) =>
    Math.max(0, v),
  ) as Rgb;
}

// ── the mapping ─────────────────────────────────────────────────────

/** The mass's own colour as the page bakes it, in linear light: the mean of
 *  its build's `INK` over the parts that carry the mass (skin, dendrite,
 *  fibre). Default draws the mass in it. */
export const BAKED_MASS: Rgb = [0.37, 0.45, 1.0];
const BAKED_LAB = oklab(BAKED_MASS);
/** The baked blue's own hue (OKLCH degrees): at full amount, Default by night. */
export const BAKED_HUE =
  ((((Math.atan2(BAKED_LAB[2], BAKED_LAB[1]) * 180) / Math.PI) % 360) + 360) %
  360;
/** Full strength: the baked blue's own chroma, so the blue at its own hue
 *  and full amount is Default. */
const FULL_CHROMA = Math.hypot(BAKED_LAB[1], BAKED_LAB[2]);

const mul3 = (a: Rgb, b: Rgb): Rgb => [a[0] * b[0], a[1] * b[1], a[2] * b[2]];

/**
 * The grade that lands the mass on `ink`: at the baked blue's lightness,
 * the hue at `a` of full strength (0 is neutral, the page's white light),
 * held at the baked mass's luminance so its presence holds. Where a hue
 * can't be reached without a negative channel, its strength is eased down.
 * `from` is the colour turned onto the hue: the baked mass, unless the
 * caller says the mass renders as another (`NIGHT_MASS`).
 */
export function massGrade({ h, a }: MindInk, from: Rgb = BAKED_MASS): Rgb {
  const r = (h * Math.PI) / 180;
  let c = FULL_CHROMA * a;
  let target = BAKED_MASS;
  for (let i = 0; i < 60; i++) {
    target = fromOklab([BAKED_LAB[0], c * Math.cos(r), c * Math.sin(r)]);
    if (Math.min(...target) >= 0) break;
    c *= 0.95;
  }
  const g = target.map((v, k) => v / from[k]) as Rgb;
  const keep = luminance(BAKED_MASS) / luminance(mul3(BAKED_MASS, g));
  return g.map((v) => v * keep) as Rgb;
}

/** The baked inks of a memory's own parts, as its build lays them (`INK`
 *  in the page's mind/build.js): membrane, nucleus, dendrite. */
export const CELL_INKS: readonly Rgb[] = [
  [0.42, 0.5, 1.0],
  [0.7, 0.78, 1.0],
  [0.36, 0.44, 1.0],
];
/**
 * By night, the colour the mass renders as at no colour: a memory's parts,
 * each counted once, mixed in OKLab. `BAKED_MASS` leaves the nucleus out,
 * and the nucleus is much paler than the membrane and the branches, so a
 * grade that turns `BAKED_MASS` white turns every nucleus cream; turning
 * this white leaves the rendered mass neutral (WP-87b step c, ruling 3).
 */
export const NIGHT_MASS: Rgb = (() => {
  const labs = CELL_INKS.map((c) => oklab(c));
  return fromOklab(
    [0, 1, 2].map(
      (k) => labs.reduce((s, l) => s + l[k], 0) / labs.length,
    ) as Rgb,
  );
})();

/** By night, what the grade turns onto the hue at `a` (inner amount): the
 *  mass as it renders at no colour, easing to the baked mass at full, so
 *  the baked blue at full is still the page's own. */
export function nightFrom(a: number): Rgb {
  return mixLight(NIGHT_MASS, BAKED_MASS, Math.max(0, Math.min(1, a)));
}

/** By night, the grade for a choice at its inner amount. */
export function nightGrade(ink: MindInk): Rgb {
  return massGrade(ink, nightFrom(ink.a));
}

/** Where the lit parts stand between the place's blue (the mass is ink)
 *  and the page's ink (the mass has colour): the place's blue until the
 *  mass really has colour, crossing over amounts 0.45 to 0.65, eased.
 *  Between the two the lit colour stands out from neither (WP-87b). */
export function litShare(a: number) {
  const t = Math.max(0, Math.min(1, (a - 0.45) / 0.2));
  return t * t * (3 - 2 * t);
}

// ── by day: the weight of the print ─────────────────────────────────

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const encode = (c: number) =>
  c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
const decode = (c: number) =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
/** The page's last pass: its filmic curve, then sRGB. */
const filmic = (x: number) =>
  clamp01((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
/** The frame's day flip with the trim eased off (`invert(1)
 *  hue-rotate(180deg)`), on an sRGB colour. */
const flipped = (c: Rgb): Rgb => {
  const y = 0.213 * (1 - c[0]) + 0.715 * (1 - c[1]) + 0.072 * (1 - c[2]);
  return c.map((v) => clamp01(2 * y - (1 - v))) as Rgb;
};
const lightness = (c: Rgb) => Math.cbrt(luminance(c.map(decode) as Rgb));
/** The mass's densities, from its hull to its core: the light the last pass
 *  is handed where the mass is drawn, an octave apart (Default prints them
 *  from about L* 66 down to 4). */
const DENSITIES = [0.2, 0.4, 0.8, 1.6, 3.2];

/** How much ink a day grade prints: the mean lightness of the mass, flipped
 *  to paper, over its densities. Lower is more ink. */
export function printWeight(grade: Rgb) {
  let sum = 0;
  for (const d of DENSITIES)
    sum += lightness(
      flipped(
        BAKED_MASS.map((m, k) => encode(filmic(d * m * grade[k]))) as Rgb,
      ),
    );
  return sum / DENSITIES.length;
}

let wheelWeight: number | null = null;
/** The wheel's own weight by day: every hue's print at full amount, averaged. */
function wheelPrint() {
  if (wheelWeight === null) {
    let sum = 0;
    for (let h = 0; h < 360; h += 10)
      sum += printWeight(massGrade({ h, a: 1 }));
    wheelWeight = sum / 36;
  }
  return wheelWeight;
}

/**
 * By day, the full-amount grade at the wheel's weight: changing the colour
 * must not change how much ink there is. A colour whose complement carries
 * much of the light (the cyans: their red is what the paper keeps) prints
 * light, so its grade is scaled until its print weighs what the wheel's
 * does on average, found from the grade itself (its lightness after the
 * flip), never from a table.
 */
export function dayGrade(h: number): Rgb {
  return weighed(massGrade({ h, a: 1 }), wheelPrint());
}

/** How fast a day print's weight falls as its grade grows, near Default's
 *  own grade: the first step `weighed` takes. */
let slope: number | null = null;
const weightSlope = () => {
  if (slope === null)
    slope =
      (printWeight(DAY_GRADE.map((v) => v * 1.01) as Rgb) -
        printWeight(DAY_GRADE)) /
      0.01;
  return slope;
};

/** A day grade scaled until its print weighs `want` (`printWeight`): the
 *  weight falls smoothly as the grade grows, so a step along Default's own
 *  slope and then a few secant steps on the scale find it (to a
 *  ten-thousandth of the weight, a hundredth of an L*). */
function weighed(g: Rgb, want: number): Rgb {
  const at = (s: number) => printWeight(g.map((v) => v * s) as Rgb) - want;
  let s0 = 1;
  let f0 = at(s0);
  if (Math.abs(f0) <= 1e-4) return g;
  let s1 = Math.min(4, Math.max(0.25, 1 - f0 / weightSlope()));
  let f1 = at(s1);
  for (let i = 0; i < 12 && Math.abs(f1) > 1e-4 && f1 !== f0; i++) {
    const s2 = Math.min(4, Math.max(0.25, s1 - (f1 * (s1 - s0)) / (f1 - f0)));
    s0 = s1;
    f0 = f1;
    s1 = s2;
    f1 = at(s1);
  }
  return g.map((v) => v * s1) as Rgb;
}

let dayWeight: number | null = null;
/** The weight Default's own day grade prints. */
const dayPrint = () => {
  if (dayWeight === null) dayWeight = printWeight(DAY_GRADE);
  return dayWeight;
};

/** How light a colour burns, as the last pass prints it: the mean
 *  lightness of its tone-mapped light over the mass's densities (as
 *  `printWeight` reads a print). */
export function burnLightness(c: Rgb) {
  let sum = 0;
  for (const d of DENSITIES)
    sum += lightness(c.map((v) => encode(filmic(d * v))) as Rgb);
  return sum / DENSITIES.length;
}

/**
 * By night, how much brighter a lit colour burns so it prints as light as
 * the page's ink would (WP-87b step c, ruling 2): an open memory lit in the
 * place's blue keeps the lightness a white one has, a lighter blue rather
 * than a dimmer one. Found from the colour's own lightness after the last
 * pass's curve, the way the day's weight is found from its grade; 1 when
 * the lit colour is the ink itself.
 */
export function litGain(lit: Rgb, ink: Rgb): number {
  const want = burnLightness(ink);
  if (Math.abs(burnLightness(lit) - want) < 1e-9) return 1;
  let lo = 1 / 64;
  let hi = 64;
  for (let i = 0; i < 40; i++) {
    const s = Math.sqrt(lo * hi);
    if (burnLightness(lit.map((v) => v * s) as Rgb) < want) lo = s;
    else hi = s;
  }
  return Math.sqrt(lo * hi);
}

/** How much colour a light keeps when it burns: the chroma of its
 *  tone-mapped light, its OKLab a and b averaged over the mass's
 *  densities. */
export function burnChroma(c: Rgb) {
  let x = 0;
  let y = 0;
  for (const d of DENSITIES) {
    const l = oklab(c.map((v) => decode(encode(filmic(d * v)))) as Rgb);
    x += l[1];
    y += l[2];
  }
  return Math.hypot(x, y) / DENSITIES.length;
}

/** How much of a lit part's colour is its fire: the engine burns it as
 *  `mix(base, u_fire, 0.8 * lit)` (tissue.js), four fifths fire and one
 *  fifth its own ink at full light. */
export const FIRE_SHARE = 0.8;

/**
 * By night, what a lit part burns for a lit colour (WP-87b step c): as
 * light as the page's ink (`litGain`), and still the lit colour, at its
 * own hue and chroma. Raised that far, the last pass's curve washes a
 * blue toward white, and the engine mixes a fifth of the part's own ink
 * into it, so its chroma is first raised (in OKLab, at its own hue) until
 * its burn, as the engine mixes it, keeps the chroma the lit colour has.
 * Found from the colour itself; the ink itself is returned as it is.
 */
export function litBurn(lit: Rgb, ink: Rgb): Rgb {
  if (lit.every((v, k) => Math.abs(v - ink[k]) < 1e-9)) return ink;
  const [L, a, b] = oklab(lit);
  const want = Math.hypot(a, b) / FIRE_SHARE;
  const at = (k: number) => {
    const c = fromOklab([L, a * k, b * k]).map((v) => Math.max(0, v)) as Rgb;
    const g = litGain(c, ink);
    return c.map((v) => v * g) as Rgb;
  };
  if (burnChroma(at(1)) >= want) return at(1);
  let lo = 1;
  let hi = 4;
  for (let i = 0; i < 30; i++) {
    const k = (lo + hi) / 2;
    if (burnChroma(at(k)) < want) lo = k;
    else hi = k;
  }
  return at((lo + hi) / 2);
}

/** By night, how light a memory's tie burns while another is open: it
 *  keeps `keep` of its light and of its lit share (`openLight`), lit with
 *  `fire` over the mass at `grade`; the mean lightness over the mass's
 *  densities, as `burnLightness` reads a burn. */
function tieBurn(fire: Rgb, grade: Rgb, keep: number) {
  const w = FIRE_SHARE * keep;
  let sum = 0;
  for (const d of DENSITIES)
    sum += lightness(
      NIGHT_MASS.map((m, k) =>
        encode(filmic(d * keep * (m * grade[k] * (1 - w) + fire[k] * w))),
      ) as Rgb,
    );
  return sum / DENSITIES.length;
}

/**
 * By night, how much of their light the ties keep while a memory is open,
 * for a choice (WP-87b step c, ruling 2): one fire lights the open memory
 * and its ties, and a fire raised to the ink's lightness in the place's
 * blue burns brighter in a tie's fainter light than the ink does, so the
 * ties keep what makes them burn as Default's ties do (`others`, lit with
 * the page's `ink`), and the open memory stands as far above them as it
 * does in Default. Found from the burn itself; `others` when the fire is
 * the ink on Default's mass.
 */
export function tieKeep(fire: Rgb, grade: Rgb, ink: Rgb, others: number) {
  const want = tieBurn(ink, [1, 1, 1], others);
  let lo = 0.05;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const k = (lo + hi) / 2;
    if (tieBurn(fire, grade, k) > want) hi = k;
    else lo = k;
  }
  return (lo + hi) / 2;
}

// ── a choice as the picture takes it ────────────────────────────────

/** By day, the last pass's grade. The page bakes its letters blue (its
 *  build's `INK`); this turns that blue so the nuclei print neutral, and the
 *  trim below pulls the rest back onto the page's ink, on its cool side, so
 *  nothing in the print is warm (measured, WP-87a ink by day). It holds the
 *  baked blue's luminance. */
export const DAY_GRADE: Rgb = [1.131, 1.015, 0.792];
/** By day, the trim the frame's flip ends with: `saturate(0.4)` in
 *  mnemos-mind.css. Everything handed in at its own colour is handed in
 *  untrimmed (`printed` in mindFrame), so it still lands where it says. */
export const DAY_TRIM = 0.4;

/** The trim the day flip ends with at an inner amount: 0.4 for the page's
 *  ink, easing off to none at full amount; 1 by night, where there is no
 *  flip. */
const innerTrim = (a: number, day: boolean) =>
  day ? DAY_TRIM + (1 - DAY_TRIM) * a : 1;

/** The last pass's grade at an inner amount: by night the mass on the
 *  colour; by day from the day's own grade toward the colour's (`full`,
 *  `dayGrade(h)`), weighed on the way so the print's weight moves straight
 *  from Default's to the colour's at full, never heavier and then lighter
 *  (WP-87b step c): the same weighing as at full, found from the grade. */
function innerGrade(h: number, a: number, day: boolean, full: Rgb): Rgb {
  if (!day) return nightGrade({ h, a });
  if (a <= 0) return DAY_GRADE;
  if (a >= 1) return full;
  const from = dayPrint();
  return weighed(
    DAY_GRADE.map((g, k) => g + (full[k] - g) * a) as Rgb,
    from + (printWeight(full) - from) * a,
  );
}

/** Where the eye reads the mass's colour: its hull, the two lightest of its
 *  densities, which cover most of what the mass draws (its cores are small
 *  and burn toward white). */
const HULL = DENSITIES.slice(0, 2);

/** The mass's mean colour in the OKLab plane (a, b) at an inner amount,
 *  printed over its hull: by night what the grade turns onto the hue
 *  (`nightFrom`), by day the baked mass flipped to paper and trimmed. */
function massPlane(h: number, a: number, day: boolean, full: Rgb) {
  const grade = innerGrade(h, a, day, full);
  const trim = innerTrim(a, day);
  const from = day ? BAKED_MASS : nightFrom(a);
  let x = 0;
  let y = 0;
  for (const d of HULL) {
    const lab = toLab(printOf(grade, trim, d, day, from));
    x += lab[1];
    y += lab[2];
  }
  return [x / HULL.length, y / HULL.length] as const;
}

/**
 * How much colour the mass is predicted to show at an inner amount: the
 * chroma of its print in the OKLab plane, after the flip by day. By night
 * the ink prints neutral, so this starts at none; by day the paper's ink has
 * a faint cool cast of its own, which a warm colour first cancels, so for
 * those hues the chroma dips before it rises.
 */
export function colourShown(h: number, a: number, day: boolean, full?: Rgb) {
  const [x, y] = massPlane(h, a, day, full ?? (day ? dayGrade(h) : BAKED_MASS));
  return Math.hypot(x, y);
}

/** How finely the curve from the amount set to the inner amount is
 *  sampled: the colour shown at every 32nd of the inner amount. */
const CURVE_STEPS = 32;
/** Each hue's curve, kept once found: colours only, nothing of a mind. */
const curves = new Map<string, Float64Array>();

/** The most colour the mass has shown by each 32nd of the inner amount.
 *  Where a warm colour is still cancelling the day's cool cast the chroma
 *  dips, and the curve holds at the cast's own chroma until the colour
 *  passes it: the first trace of the colour shows as much as the cast did. */
function curveOf(h: number, day: boolean, full?: Rgb) {
  const key = `${day ? "day" : "night"}:${h}`;
  const kept = curves.get(key);
  if (kept) return kept;
  const f = full ?? (day ? dayGrade(h) : BAKED_MASS);
  const c = new Float64Array(CURVE_STEPS + 1);
  c[0] = colourShown(h, 0, day, f);
  for (let i = 1; i <= CURVE_STEPS; i++)
    c[i] = Math.max(c[i - 1], colourShown(h, i / CURVE_STEPS, day, f));
  if (curves.size >= 1024) curves.clear();
  curves.set(key, c);
  return c;
}

/**
 * The amount a person sets is the share of the full colour they see
 * (WP-87b step c, ruling 5): the first inner amount at which the mass's
 * chroma (`colourShown`) has gone that share of the way from the ink's to
 * the full colour's, per hue and theme, so the colour rises evenly as the
 * amount does. 0 is 0 and 1 is 1
 * exactly; found from the grade itself (its colour at every 32nd of the
 * inner amount, read between), never from a table of hand numbers.
 */
export function innerAmount(h: number, seen: number, day: boolean, full?: Rgb) {
  if (!(seen > 0)) return 0;
  if (seen >= 1) return 1;
  const c = curveOf(h, day, full);
  const want = c[0] + (c[CURVE_STEPS] - c[0]) * seen;
  let lo = 0;
  let hi = CURVE_STEPS;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (c[m] <= want) lo = m;
    else hi = m;
  }
  const span = c[hi] - c[lo];
  return (lo + (span > 0 ? (want - c[lo]) / span : 0)) / CURVE_STEPS;
}

/** The trim the day flip ends with for a choice: 0.4 for the page's ink,
 *  easing off to none at full colour; 1 by night, where there is no flip.
 *  `full` is `dayGrade(ink.h)` when the caller already has it. */
export function trimOf(ink: MindInk | null, day: boolean, full?: Rgb) {
  if (!day) return 1;
  return ink ? innerTrim(innerAmount(ink.h, ink.a, day, full), day) : DAY_TRIM;
}

/** The last pass's grade for a choice: by night the mass on the colour
 *  (none, the page as it is); by day from the day's own grade toward the
 *  colour's, at the wheel's weight. The amount is the share of the colour
 *  seen (`innerAmount`). `full` is `dayGrade(ink.h)` when the caller
 *  already has it. */
export function gradeOf(ink: MindInk | null, day: boolean, full?: Rgb): Rgb {
  if (!day)
    return ink
      ? innerGrade(ink.h, innerAmount(ink.h, ink.a, false), false, BAKED_MASS)
      : [1, 1, 1];
  if (!ink) return DAY_GRADE;
  const to = full ?? dayGrade(ink.h);
  return innerGrade(ink.h, innerAmount(ink.h, ink.a, true, to), true, to);
}

/** The density a swatch shows the mass at: the middle of its range (the
 *  geometric middle of `DENSITIES`). */
export const SWATCH_DENSITY = 0.8;

/** The mass as it prints, in sRGB: by night the light the last pass draws
 *  at `density`; by day that light turned to ink by the frame's flip and
 *  trimmed. */
export function printOf(
  grade: Rgb,
  trim: number,
  density: number,
  day: boolean,
  mass: Rgb = BAKED_MASS,
): Rgb {
  const lit = mass.map((m, k) => encode(filmic(density * m * grade[k]))) as Rgb;
  if (!day) return lit;
  const ink = flipped(lit);
  const y = 0.213 * ink[0] + 0.715 * ink[1] + 0.072 * ink[2];
  return ink.map((v) => clamp01(y + (v - y) * trim)) as Rgb;
}

/** A choice's colour as the mind prints it (no choice is Default): what the
 *  well shows, sRGB. */
export function swatchOf(ink: MindInk | null, day: boolean, full?: Rgb): Rgb {
  return printOf(
    gradeOf(ink, day, full),
    trimOf(ink, day, full),
    SWATCH_DENSITY,
    day,
    !day && ink ? nightFrom(innerAmount(ink.h, ink.a, false)) : BAKED_MASS,
  );
}

const toLab = (srgb: Rgb) => oklab(srgb.map(decode) as Rgb);
const toSrgb = (lab: Rgb) =>
  fromOklab(lab).map((v) => clamp01(encode(Math.max(0, v)))) as Rgb;

/** The wheel's one lightness per theme (OKLab L): the page's ink as the
 *  mind prints it, a light tint by night and a deep shade by day. */
export function discLightness(day: boolean) {
  return toLab(swatchOf({ h: 0, a: 0 }, day))[0];
}

/**
 * A point of the wheel, sRGB: the colour the mind prints at that hue and
 * amount, its hue and chroma kept, at the wheel's one lightness `L`; a
 * chroma the screen can't show is eased down until it can.
 */
export function discColour(
  h: number,
  a: number,
  day: boolean,
  L: number,
  full?: Rgb,
): Rgb {
  const [, x, y] = toLab(swatchOf({ h, a }, day, full));
  for (let s = 1; s > 0.02; s *= 0.92) {
    const c = fromOklab([L, x * s, y * s]);
    if (Math.min(...c) >= -1e-4 && Math.max(...c) <= 1 + 1e-4)
      return toSrgb([L, x * s, y * s]);
  }
  return toSrgb([L, 0, 0]);
}
