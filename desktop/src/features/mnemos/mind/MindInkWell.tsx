/**
 * The mind's colour (WP-87b, decisions 6 to 9): a well at the pane's top
 * right holding the colour the mind is printed in, and, from it, the
 * wheel, in the app's own popover. Hue by angle, amount by distance from
 * the centre, the centre the page's own ink. The whole mind follows the
 * knob while it moves (`onSteer`); the choice is kept when it lands (the
 * knob let go, a key step, Default), never during a drag (`onChoose`). A
 * wheel closed while the knob is held lands nothing: the picture goes back
 * to the choice kept.
 */
import * as React from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui/popover";
import {
  dayGrade,
  discColour,
  discLightness,
  type MindInk,
  type Rgb,
  swatchOf,
} from "./mindInk";
import {
  defaultInk,
  inkAt,
  MAGNET_PX,
  pointOf,
  stepped,
  wordsOf,
} from "./mindWheel";

/** The wheel's size across, CSS pixels. */
const DISC = 168;
const R = DISC / 2;
/** What the disc's keys do, said once to a reader. */
const KEYS_HINT =
  "Left and right change the colour, up and down change how much. Home for ink.";

const css = ([r, g, b]: Rgb) =>
  `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;

type Props = {
  /** The choice kept; null is Default. */
  ink: MindInk | null;
  /** The app's light card (the picture printed as ink). */
  day: boolean;
  /** Every move of the knob: the picture follows. */
  onSteer: (ink: MindInk | null) => void;
  /** A choice landed: kept. */
  onChoose: (ink: MindInk | null) => void;
};

export function MindInkWell({ ink, day, onSteer, onChoose }: Props) {
  const [open, setOpen] = React.useState(false);
  // What the wheel shows: the choice, or where the knob is while it moves.
  const [knob, setKnob] = React.useState<MindInk | null>(ink);
  const holding = React.useRef(false);
  React.useEffect(() => {
    if (!open) setKnob(ink);
  }, [ink, open]);
  const swatch = React.useMemo(() => css(swatchOf(knob, day)), [knob, day]);
  return (
    <Popover
      onOpenChange={(next) => {
        // Closed while the knob is held (Escape, or any other way): nothing
        // lands, and the picture goes back to the choice kept.
        if (!next && holding.current) {
          holding.current = false;
          setKnob(ink);
          onSteer(ink);
        }
        setOpen(next);
      }}
      open={open}
    >
      <PopoverTrigger asChild>
        <button
          aria-label="The mind's colour"
          className="luca-mnemos-ink-well"
          data-testid="mnemos-mind-ink-well"
          type="button"
        >
          <span
            aria-hidden
            className="luca-mnemos-ink-well-disc"
            style={{ background: swatch }}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-auto"
        data-testid="mnemos-mind-ink-wheel"
        sideOffset={8}
      >
        <Wheel
          day={day}
          holding={holding}
          knob={knob}
          onChoose={(next) => {
            setKnob(next);
            onChoose(next);
          }}
          onSteer={(next) => {
            setKnob(next);
            onSteer(next);
          }}
          swatch={swatch}
        />
      </PopoverContent>
    </Popover>
  );
}

function Wheel({
  day,
  holding,
  knob,
  onChoose,
  onSteer,
  swatch,
}: {
  day: boolean;
  holding: React.MutableRefObject<boolean>;
  knob: MindInk | null;
  onChoose: (ink: MindInk | null) => void;
  onSteer: (ink: MindInk | null) => void;
  swatch: string;
}) {
  const canvas = React.useRef<HTMLCanvasElement>(null);
  const disc = React.useRef<HTMLDivElement>(null);
  const hint = React.useId();
  // Where the knob is held while the pointer has it: under it, or at the
  // centre within the magnet, where the colour is.
  const [held, setHeld] = React.useState<{ x: number; y: number } | null>(null);
  const last = React.useRef<MindInk | null>(knob);
  if (!holding.current) last.current = knob;
  const at = knob ?? defaultInk(day);

  React.useLayoutEffect(() => {
    const el = canvas.current;
    if (el) paintDisc(el, day);
  }, [day]);

  const aim = (e: React.PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const dx = e.clientX - (box.left + box.width / 2);
    const dy = e.clientY - (box.top + box.height / 2);
    const next = inkAt(dx, dy, R, last.current ?? defaultInk(day));
    const d = Math.hypot(dx, dy);
    const k = d <= MAGNET_PX ? 0 : d > R ? R / d : 1;
    holding.current = true;
    setHeld({ x: dx * k, y: dy * k });
    last.current = next;
    onSteer(next);
  };
  const letGo = () => {
    if (!holding.current) return;
    holding.current = false;
    setHeld(null);
    onChoose(last.current);
  };
  const point = held ?? pointOf(at, R);
  const words = wordsOf(knob);

  return (
    <div className="luca-mnemos-ink-wheel">
      <div
        aria-describedby={hint}
        aria-label="The mind's colour"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={Math.round(at.a * 100)}
        aria-valuetext={words}
        className="luca-mnemos-ink-disc"
        data-held={held ? "" : undefined}
        data-testid="mnemos-mind-ink-disc"
        onKeyDown={(e) => {
          const next = stepped(at, e.key, e.shiftKey);
          if (!next) return;
          e.preventDefault();
          onSteer(next);
          onChoose(next);
        }}
        onLostPointerCapture={letGo}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          e.currentTarget.focus();
          aim(e);
        }}
        onPointerMove={(e) => {
          if (holding.current) aim(e);
        }}
        onPointerUp={letGo}
        ref={disc}
        role="slider"
        tabIndex={0}
      >
        <canvas
          aria-hidden
          className="luca-mnemos-ink-disc-paint"
          height={DISC}
          ref={canvas}
          width={DISC}
        />
        <span
          aria-hidden
          className="luca-mnemos-ink-knob"
          style={{
            background: swatch,
            transform: `translate(${point.x}px, ${point.y}px)`,
          }}
        />
      </div>
      <span className="sr-only" id={hint}>
        {KEYS_HINT}
      </span>
      <p className="luca-mnemos-ink-caption text-xs">
        {/* Said once, by the disc's value. */}
        <span aria-hidden data-testid="mnemos-mind-ink-words">
          {words}
        </span>
        {knob ? (
          <button
            className="luca-mnemos-link"
            data-testid="mnemos-mind-ink-default"
            onClick={() => {
              // The button goes with the choice: the keyboard stays on the
              // wheel.
              disc.current?.focus();
              onSteer(null);
              onChoose(null);
            }}
            type="button"
          >
            Default
          </button>
        ) : null}
      </p>
    </div>
  );
}

// ── the disc's paint ────────────────────────────────────────────────

/** The table the disc is filled from: hue every 2 degrees by amount every
 *  sixteenth, each the colour the mind prints there at the theme's one
 *  lightness. */
const TABLE_HUES = 180;
const TABLE_AMOUNTS = 17;
/** Each theme's disc, painted once per pixel scale for as long as the app
 *  runs: colours only, nothing of a mind. */
const painted = new Map<string, ImageData>();

/** A fixed noise per pixel (an integer hash), so the dither is the same
 *  every time the disc is painted. */
function noise(i: number) {
  let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x / 4294967296;
}

function discImage(n: number, day: boolean): ImageData {
  const key = `${day ? "day" : "night"}:${n}`;
  const kept = painted.get(key);
  if (kept) return kept;
  const L = discLightness(day);
  const table = new Float32Array(TABLE_HUES * TABLE_AMOUNTS * 3);
  for (let i = 0; i < TABLE_HUES; i++) {
    const h = (i * 360) / TABLE_HUES;
    const full = day ? dayGrade(h) : undefined;
    for (let j = 0; j < TABLE_AMOUNTS; j++)
      table.set(
        discColour(h, j / (TABLE_AMOUNTS - 1), day, L, full),
        (i * TABLE_AMOUNTS + j) * 3,
      );
  }
  const image = new ImageData(n, n);
  const r = n / 2;
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const dx = x + 0.5 - r;
      const dy = y + 0.5 - r;
      const d = Math.hypot(dx, dy);
      const edge = Math.max(0, Math.min(1, r - d + 0.5));
      if (edge <= 0) continue;
      const hf =
        ((((Math.atan2(-dy, dx) * 180) / Math.PI + 360) % 360) * TABLE_HUES) /
        360;
      const i0 = Math.floor(hf) % TABLE_HUES;
      const i1 = (i0 + 1) % TABLE_HUES;
      const ti = hf - Math.floor(hf);
      const af = Math.min(1, d / r) * (TABLE_AMOUNTS - 1);
      const j0 = Math.min(TABLE_AMOUNTS - 2, Math.floor(af));
      const tj = af - j0;
      const p = (y * n + x) * 4;
      for (let k = 0; k < 3; k++) {
        const at = (i: number, j: number) =>
          table[(i * TABLE_AMOUNTS + j) * 3 + k];
        const v =
          (at(i0, j0) * (1 - ti) + at(i1, j0) * ti) * (1 - tj) +
          (at(i0, j0 + 1) * (1 - ti) + at(i1, j0 + 1) * ti) * tj;
        const dither = noise(p + k) + noise(p + k + 1_000_003) - 1;
        image.data[p + k] = Math.max(
          0,
          Math.min(255, Math.round(v * 255 + dither)),
        );
      }
      image.data[p + 3] = Math.round(edge * 255);
    }
  painted.set(key, image);
  return image;
}

/**
 * The disc for a theme: each point the colour the mind prints at its hue
 * and amount, at the theme's one lightness, so the yellow on the day wheel
 * is the ochre the mind will be. Dithered by a step of one level so it
 * never bands; its rim drawn soft. Painted once, then put back.
 */
function paintDisc(el: HTMLCanvasElement, day: boolean) {
  const n = Math.round(DISC * Math.min(2, window.devicePixelRatio || 1));
  if (el.width !== n) {
    el.width = n;
    el.height = n;
  }
  el.getContext("2d")?.putImageData(discImage(n, day), 0, 0);
}
