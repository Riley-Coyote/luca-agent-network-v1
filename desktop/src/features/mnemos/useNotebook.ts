import * as React from "react";

import type { Ask } from "./adapt";
import { codeOf, mnemosPlace, onPlaceWrite } from "./api";
import type { BookHello } from "./book";
import {
  countsMoved,
  type Loaded,
  loadSummary,
  NOTHING_LOADED,
  readAgain,
  readNow,
  SUMMARY_EVERY_MS,
  unchanged,
} from "./notebookLoad";
import { helloOf } from "./notebookShapes";

/** Which Mnemos the open mind's process is: one that gives the notebook
 *  (its `hello`), an older one, or not known yet. */
export type Engine =
  | { kind: "asking" }
  | { kind: "newer"; hello: BookHello }
  | { kind: "older" };

/** What the open mind's Mnemos said to `hello`, once it is open. */
export function useEngine(mind: string, open: boolean): Engine {
  const [engine, setEngine] = React.useState<Engine>({ kind: "asking" });
  React.useEffect(() => {
    if (!open) return;
    let current = true;
    mnemosPlace.hello(mind).then(
      (said) => {
        if (!current) return;
        const hello = helloOf(said);
        setEngine(hello ? { kind: "newer", hello } : { kind: "older" });
      },
      () => {
        // The place's command isn't there (an older app talking to its own
        // engine): read it as before.
        if (current) setEngine({ kind: "older" });
      },
    );
    return () => {
      current = false;
    };
  }, [mind, open]);
  return engine;
}

/** The notebook as last read, and why the last read failed if it did. */
export type NotebookState = Loaded & { failed: string | null };

const NOTHING: NotebookState = { ...NOTHING_LOADED, failed: null };

/** What the hook holds: the reading, and the holding it belongs to. */
type Held = { hold: number | null; state: NotebookState };

/**
 * A newer Mnemos's notebook (WP-85). Held while `hold` is current (the place's
 * one clock, `placeClock.ts`): kept through a hidden window for two minutes,
 * let go with the holding. Read while also `visible`: the summary every five
 * seconds; the same token sets nothing; a moved token is read again now or
 * within the minute (`readNow`); hidden, nothing is asked.
 */
export function useNotebook(
  ask: Ask,
  mind: string,
  hold: number | null,
  on: boolean,
  visible: boolean,
): NotebookState {
  const holding = on ? hold : null;
  const [held, setHeld] = React.useState<Held>({ hold: null, state: NOTHING });
  // What was read, the moment it last landed, and whether the person wrote
  // since: for the loop, without a render.
  const reading = React.useRef<{
    hold: number | null;
    loaded: Loaded;
    lastRead: number | null;
    wrote: boolean;
    failed: boolean;
  }>({
    hold: null,
    loaded: NOTHING_LOADED,
    lastRead: null,
    wrote: false,
    failed: false,
  });
  if (reading.current.hold !== holding) {
    // The old holding's reading goes now, even from a loop still out.
    reading.current.loaded = NOTHING_LOADED;
    reading.current = {
      hold: holding,
      loaded: NOTHING_LOADED,
      lastRead: null,
      wrote: false,
      failed: false,
    };
  }
  // Leaving the place or switching mind unmounts the card and it never
  // renders again, so `reading.current` never moves: a read still out must
  // also stop on that, and what it held goes with it. (Set again on mount
  // for React's test double mount.)
  const gone = React.useRef(false);
  React.useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      reading.current.loaded = NOTHING_LOADED;
    };
  }, []);
  // A holding let go, or another begun: what was held goes from memory.
  React.useEffect(() => {
    setHeld((before) =>
      before.hold === holding ? before : { hold: holding, state: NOTHING },
    );
  }, [holding]);
  // ...and from React's own spare: React keeps the previous render of this
  // card (its hooks' state and memos) to reuse for the next one, so after
  // the render that cleared the reading, the one before it, which still
  // holds the whole reading, stays reachable until the card renders again;
  // hidden, nothing else would make it. One more render with nothing in it
  // replaces that spare too.
  const [, renderAgain] = React.useReducer((n: number) => n + 1, 0);
  const cleared = React.useRef<number | null | undefined>(undefined);
  React.useEffect(() => {
    if (held.state !== NOTHING || cleared.current === held.hold) return;
    cleared.current = held.hold;
    renderAgain();
  }, [held]);
  React.useEffect(
    () =>
      onPlaceWrite((wrote) => {
        if (wrote === mind) reading.current.wrote = true;
      }),
    [mind],
  );
  const looking = holding !== null && visible;
  React.useEffect(() => {
    // Each holding is read by a loop of its own.
    const mine = reading.current;
    if (!looking || mine.hold !== holding) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Shown again with a reading held: it counts as arriving.
    let arriving = true;
    const turn = async () => {
      try {
        const summary = await loadSummary(ask);
        if (!current) return;
        // What is held is looked at here, after the wait, and not kept past
        // this step (`readAgain`).
        const step = ((before: Loaded) =>
          unchanged(summary, before)
            ? "same"
            : readNow({
                  empty: !(before.life && before.memories),
                  wrote: mine.wrote,
                  arriving,
                  countsMoved: countsMoved(summary, before.summary),
                  lastRead: mine.lastRead,
                  now: Date.now(),
                })
              ? "read"
              : "later")(mine.loaded);
        if (step === "same") {
          // Nothing changed: nothing is set, nothing renders.
          if (mine.failed) {
            mine.failed = false;
            setHeld((h) => ({
              hold: h.hold,
              state: { ...h.state, failed: null },
            }));
          }
        } else if (step === "read") {
          // A write heard during this reading is the next one's; one before
          // it is forgotten only once this reading lands.
          const wrote = mine.wrote;
          mine.wrote = false;
          let next: Loaded;
          try {
            ({ next } = await readAgain(
              ask,
              () => mine.loaded,
              summary,
              // Still this holding's: a let-go, another holding, or the card
              // gone stops it at its next wait. A hide alone doesn't; it lands.
              () => !gone.current && reading.current === mine,
            ));
          } catch (error) {
            if (wrote) mine.wrote = true;
            throw error;
          }
          if (gone.current || reading.current !== mine) return;
          mine.loaded = next;
          mine.lastRead = Date.now();
          mine.failed = false;
          setHeld({ hold: mine.hold, state: { ...next, failed: null } });
        }
        arriving = false;
      } catch (error) {
        if (current) {
          mine.failed = true;
          const failed = codeOf(error);
          setHeld((h) =>
            h.state.failed === failed
              ? h
              : { hold: mine.hold, state: { ...h.state, failed } },
          );
        }
      } finally {
        if (current) timer = setTimeout(turn, SUMMARY_EVERY_MS);
      }
    };
    void turn();
    return () => {
      current = false;
      if (timer) clearTimeout(timer);
    };
  }, [ask, looking, holding]);
  return held.hold === holding && holding !== null ? held.state : NOTHING;
}

/**
 * The open mind's pictures, by their notebook path, as addresses the page
 * can show: read once each through `mnemos_place_picture` (only a path the
 * engine listed this session), kept as object URLs while the holding lasts
 * (the place's one clock), and let go with it.
 */
export function usePictures(mind: string, hold: number | null) {
  const urls = React.useRef(new Map<string, Promise<string | null>>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new holding (or none) lets the pictures go (its cleanup).
  React.useEffect(() => {
    const held = urls.current;
    const letGo = () => {
      for (const url of held.values())
        void url.then((u) => {
          if (u) URL.revokeObjectURL(u);
        });
      held.clear();
    };
    // Let go with the words (hidden two minutes, or the place left); read
    // again as the rooms ask.
    return letGo;
  }, [hold]);
  return React.useCallback(
    (path: string): Promise<string | null> => {
      const known = urls.current.get(path);
      if (known) return known;
      const url = mnemosPlace.picture(mind, path).then(
        (bytes) => URL.createObjectURL(new Blob([bytes])),
        () => null,
      );
      urls.current.set(path, url);
      return url;
    },
    [mind],
  );
}
