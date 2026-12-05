/**
 * The place's one clock (WP-85, Decided 1): what the place holds of a mind
 * (the notebook, the rooms' words, the pictures, The mind's frame, drafts
 * made of the mind's words) is kept while the window is hidden, for two
 * minutes, and let go after. Coming back inside the two minutes redoes
 * nothing. Made while the window is hidden, it holds nothing until the
 * window is shown. Pure: the window, the time and the timers are handed in,
 * so the unit tests drive it.
 */

/** How long the window may be hidden before the place lets go: the same
 *  two minutes after which the engine's process ends (Rust,
 *  `mnemos_place.rs` `HIDDEN_LIMIT`). */
export const LET_GO_AFTER_MS = 120_000;

/**
 * Where the place stands: whether the window is on screen, and which
 * holding is current. `hold` is null once everything was let go (hidden two
 * minutes); a new number is a new holding, so whatever was held under
 * another number is gone.
 */
export type Hold = { visible: boolean; hold: number | null };

type Timer = unknown;

export type ClockWorld = {
  visible: () => boolean;
  now: () => number;
  later: (run: () => void, ms: number) => Timer;
  cancel: (timer: Timer) => void;
};

export type PlaceClock = {
  /** The same object until something changes. */
  snapshot: () => Hold;
  /** The window's visibility may have changed: look again. */
  look: () => void;
  subscribe: (heard: () => void) => () => void;
  /** Stops its timer (the place left). */
  stop: () => void;
  /** Lets go now, exactly as the two minutes running out would: only while
   *  the window is hidden, and only once. For a word from outside the page
   *  that the time is up (the app's native side, on its own timer). */
  letGoNow: () => void;
};

export function placeClock(
  world: ClockWorld,
  limit = LET_GO_AFTER_MS,
): PlaceClock {
  let next = 1;
  // Made while hidden, nothing is held yet: the first holding begins when
  // the window is shown, so nothing of a mind is read before anyone can see.
  const born = world.visible();
  let held: Hold = { visible: born, hold: born ? next++ : null };
  let hiddenAt: number | null = held.visible ? null : world.now();
  let timer: Timer | null = null;
  const heard = new Set<() => void>();
  const become = (to: Hold) => {
    if (to.visible === held.visible && to.hold === held.hold) return;
    held = to;
    for (const tell of [...heard]) tell();
  };
  const letGo = () => {
    timer = null;
    if (!held.visible) become({ visible: false, hold: null });
  };
  const arm = () => {
    if (timer !== null || held.hold === null || hiddenAt === null) return;
    timer = world.later(letGo, Math.max(0, hiddenAt + limit - world.now()));
  };
  const look = () => {
    const visible = world.visible();
    if (!visible) {
      if (held.visible) {
        hiddenAt = world.now();
        become({ visible: false, hold: held.hold });
      }
      arm();
      return;
    }
    if (held.visible) return;
    if (timer !== null) world.cancel(timer);
    timer = null;
    // A timer that ran late (a hidden window's are slowed) is not trusted:
    // the time hidden is, and decides before anything is drawn.
    const long = hiddenAt !== null && world.now() - hiddenAt >= limit;
    hiddenAt = null;
    become({
      visible: true,
      hold: held.hold === null || long ? next++ : held.hold,
    });
  };
  arm();
  return {
    snapshot: () => held,
    look,
    subscribe(tell) {
      heard.add(tell);
      return () => {
        heard.delete(tell);
      };
    },
    stop() {
      if (timer !== null) world.cancel(timer);
      timer = null;
    },
    letGoNow() {
      if (timer !== null) world.cancel(timer);
      letGo();
    },
  };
}
