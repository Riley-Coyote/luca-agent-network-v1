/**
 * The wheel's arithmetic (WP-87b, decisions 7 and 8): where a choice sits
 * on the disc and back, the keys' steps, the colour's plain name, and the
 * picture following the knob through OKLab. Pure: no element, no store.
 *
 * Hue is the OKLCH hue, by angle, counter-clockwise from the right (as the
 * OKLab plane's own axes: a to the right, b up); amount is the distance
 * from the centre over the disc's radius. The centre is Ink.
 */
import { BAKED_HUE, type MindInk } from "./mindInk";

/** Within this many pixels of the centre, the knob settles on it (Ink). */
export const MAGNET_PX = 10;
/** The keys' steps: the hue in degrees, the amount in its own units. */
export const HUE_STEP = 5;
export const AMOUNT_STEP = 0.05;
/** Shift makes a key's step this many times as large. */
export const SHIFT_TIMES = 3;
/** How quickly the picture follows the knob: the time constant, seconds. */
export const FOLLOW_TAU = 0.05;

const wrap = (h: number) => ((h % 360) + 360) % 360;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const tidy = (x: number) => Math.round(x * 1e6) / 1e6;
/** A hue tidied and then wrapped, so rounding can never leave it at 360. */
const hue = (h: number) => wrap(tidy(h));

/** Where the knob shows Default: the place's own picture. By night that is
 *  the baked blue at full amount; by day it is the page's ink, the centre. */
export function defaultInk(day: boolean): MindInk {
  return { h: hue(BAKED_HUE), a: day ? 0 : 1 };
}

/**
 * A pointer on the disc to a choice. `dx`, `dy` are from the disc's centre
 * in CSS pixels (y down), `radius` the disc's; within `MAGNET_PX` of the
 * centre it is Ink, keeping the hue it had so the amount can rise again
 * from where it was.
 */
export function inkAt(
  dx: number,
  dy: number,
  radius: number,
  was: MindInk,
): MindInk {
  const d = Math.hypot(dx, dy);
  if (d <= MAGNET_PX) return { h: hue(was.h), a: 0 };
  return {
    h: hue((Math.atan2(-dy, dx) * 180) / Math.PI),
    a: tidy(clamp01(d / radius)),
  };
}

/** A choice to where its knob sits, from the disc's centre (y down). */
export function pointOf({ h, a }: MindInk, radius: number) {
  const r = (h * Math.PI) / 180;
  return { x: Math.cos(r) * a * radius, y: -Math.sin(r) * a * radius };
}

/**
 * A key on the disc: the next choice, or null when the key is not the
 * disc's. Right and left turn the hue, up and down change the amount,
 * Shift makes the step three times as large, Home goes to Ink. From
 * Default the step starts where Default's knob shows.
 */
export function stepped(
  ink: MindInk,
  key: string,
  shift: boolean,
): MindInk | null {
  const times = shift ? SHIFT_TIMES : 1;
  switch (key) {
    case "ArrowRight":
      return { h: hue(ink.h + HUE_STEP * times), a: ink.a };
    case "ArrowLeft":
      return { h: hue(ink.h - HUE_STEP * times), a: ink.a };
    case "ArrowUp":
      return { h: hue(ink.h), a: tidy(clamp01(ink.a + AMOUNT_STEP * times)) };
    case "ArrowDown":
      return { h: hue(ink.h), a: tidy(clamp01(ink.a - AMOUNT_STEP * times)) };
    case "Home":
      return { h: hue(ink.h), a: 0 };
    default:
      return null;
  }
}

/** The twelve names, each from the hue it starts at (OKLCH degrees) to the
 *  next one's: set where each looks like its name in the mind's own print. */
export const NAMES: readonly (readonly [number, string])[] = [
  [15, "Red"],
  [45, "Orange"],
  [70, "Amber"],
  [95, "Yellow"],
  [115, "Lime"],
  [135, "Green"],
  [165, "Teal"],
  [190, "Cyan"],
  [230, "Blue"],
  [280, "Indigo"],
  [300, "Violet"],
  [325, "Rose"],
];

/** A hue's plain name. */
export function nameOf(h: number): string {
  const at = wrap(h);
  let name = NAMES[NAMES.length - 1][1];
  for (const [from, n] of NAMES) if (at >= from) name = n;
  return name;
}

/** The choice in plain words, as the caption shows it and a reader hears
 *  it: "Default", "Ink", or the colour and how much ("Amber, 60%"). */
export function wordsOf(ink: MindInk | null): string {
  if (!ink) return "Default";
  const pct = Math.round(ink.a * 100);
  return pct === 0 ? "Ink" : `${nameOf(ink.h)}, ${pct}%`;
}

/** A choice as its point on the OKLab plane (amount as chroma's share). */
const plane = ({ h, a }: MindInk) => {
  const r = (h * Math.PI) / 180;
  return [a * Math.cos(r), a * Math.sin(r)] as const;
};

/**
 * The picture's colour one frame on, following the knob: through OKLab,
 * straight across the plane rather than round the hue circle, so it
 * changes the way light does, closing `1 − e^(−dt/τ)` of the way each
 * frame. `tau` 0 (reduced motion) is immediate. Settled within a
 * thousandth, it is the target exactly.
 */
export function followed(
  shown: MindInk,
  target: MindInk,
  dt: number,
  tau = FOLLOW_TAU,
): MindInk {
  const k = tau <= 0 ? 1 : 1 - Math.exp(-dt / tau);
  const [x0, y0] = plane(shown);
  const [x1, y1] = plane(target);
  const x = x0 + (x1 - x0) * k;
  const y = y0 + (y1 - y0) * k;
  if (Math.hypot(x1 - x, y1 - y) < 1e-3) return target;
  if (k <= 0) return shown;
  const a = Math.hypot(x, y);
  return {
    h: a < 1e-6 ? target.h : wrap((Math.atan2(y, x) * 180) / Math.PI),
    a: clamp01(a),
  };
}

/**
 * One step of the picture following the knob: the colour to light it with
 * now, and whether it has settled. A target of Default (null) settles on
 * Default itself, so the light handed on is Default's own, exactly, never
 * a colour that merely looks like it. A step back in time counts as none.
 */
export function followStep(
  shown: MindInk | null,
  target: MindInk | null,
  day: boolean,
  dt: number,
  tau = FOLLOW_TAU,
): { ink: MindInk | null; settled: boolean } {
  const home = defaultInk(day);
  const to = target ?? home;
  const at = followed(shown ?? home, to, Math.max(0, dt), tau);
  const settled = at === to;
  return { ink: settled ? target : at, settled };
}
