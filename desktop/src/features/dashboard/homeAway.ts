import { PRESENCE_IDLE_TIMEOUT_MS } from "@/features/presence/lib/presence";

/**
 * Here and away, for Home's "While you were away" (WP-69).
 *
 * He is here when he does anything in Polyphonic (pointer, key, wheel or
 * touch, in any of its windows) and away after ten minutes without any of
 * it: the app's own Away rule. The app's Away state cannot say when his last
 * input in Polyphonic was: it keeps that time privately, moves it with input
 * anywhere on the Mac, and counts a window coming to the front. So this
 * listens for itself, only while Home's switch is on.
 *
 * Home keeps one time, `since`: where its story starts. The first time ever
 * it is now, and there is no story. When he becomes away it moves up to the
 * time he was last here, but only if he has looked at Home since it was last
 * set. What it holds runs from `since` to the moment he came back (the first
 * input after an away, or the app's start); while he is away it is open.
 *
 * Kept on this Mac for each community: the time he was last here (written at
 * most once a minute), `since`, and whether he has looked.
 */

/** Away after this long without input: the app's own Away rule. */
export const HOME_AWAY_AFTER_MS = PRESENCE_IDLE_TIMEOUT_MS;

/** The time he was last here is written at most this often. */
export const HOME_AWAY_WRITE_EVERY_MS = 60_000;

/** Input this close to the last is not heard again. */
const HEARD_EVERY_MS = 1_000;

const KEY_PREFIX = "polyphonic-home-away-v1:";

/** What is kept on this Mac, for one community. */
export type HomeAwayRecord = {
  /** When he was last here (ms). */
  lastHere: number;
  /** Where the story starts (ms). */
  since: number;
  /** Whether he has looked at Home since `since` was set. */
  looked: boolean;
};

/** What Home reads of the story. */
export type HomeAwayStory = {
  /** Where the story starts (ms). */
  since: number;
  /** He is away: the story is open, and grows. */
  away: boolean;
  /** When he came back (ms): the story's end while he is here. */
  backAt: number;
};

/** The earliest a kept time can be: this app did not exist before 2024. */
const EARLIEST = Date.UTC(2024, 0, 1);

/** A kept time that is a real time: a finite number, not before 2024. */
const realTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= EARLIEST;

/** A kept record, if it is one: a record whose times are not real times is
 *  as none (WP-69 round 3), so no story ever starts before this app was. */
export function homeAwayParse(raw: string | null): HomeAwayRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<HomeAwayRecord> | null;
    if (
      !value ||
      !realTime(value.lastHere) ||
      !realTime(value.since) ||
      typeof value.looked !== "boolean"
    )
      return null;
    return {
      lastHere: value.lastHere as number,
      looked: value.looked,
      since: value.since as number,
    };
  } catch {
    return null;
  }
}

/** The record as the app starts, from what was kept: the first time ever,
 *  the story starts now; after an away while the app was closed, it moves up
 *  to when he was last here, if he had looked. The start is a return. */
export function homeAwayStart(
  kept: HomeAwayRecord | null,
  now: number,
): HomeAwayRecord {
  if (!kept) return { lastHere: now, looked: false, since: now };
  const wentAway = now - kept.lastHere >= HOME_AWAY_AFTER_MS;
  return {
    ...(wentAway ? homeAwayLeave(kept, kept.lastHere) : kept),
    lastHere: now,
  };
}

/** The record as he becomes away, last here at `lastHere`: the story moves
 *  up to that time if he has looked at Home since it was last set. */
export function homeAwayLeave(
  record: HomeAwayRecord,
  lastHere: number,
): HomeAwayRecord {
  return record.looked
    ? { lastHere, looked: false, since: lastHere }
    : { ...record, lastHere };
}

type Watch = {
  key: string;
  /** The window that keeps the story; another only says he is here. */
  main: boolean;
  record: HomeAwayRecord;
  lastInput: number;
  writtenAt: number;
  story: HomeAwayStory;
  timer: ReturnType<typeof setTimeout> | undefined;
  stop: () => void;
};

let watch: Watch | null = null;
const listeners = new Set<() => void>();

const publish = () => {
  for (const listener of listeners) listener();
};

function read(key: string) {
  try {
    return homeAwayParse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function write(key: string, record: HomeAwayRecord) {
  try {
    localStorage.setItem(key, JSON.stringify(record));
  } catch {
    // The story is only as good as this Mac's storage; nothing else waits.
  }
}

/** Keeps when he was last here: the whole record from the window that
 *  keeps the story, only the time from any other. */
function keep(current: Watch, at: number) {
  current.writtenAt = at;
  const kept = read(current.key);
  const lastHere = Math.max(at, kept?.lastHere ?? 0);
  if (current.main) {
    current.record = { ...current.record, lastHere };
    write(current.key, current.record);
  } else if (kept) write(current.key, { ...kept, lastHere });
}

function schedule(current: Watch) {
  clearTimeout(current.timer);
  current.timer = setTimeout(
    () => check(current),
    Math.max(0, current.lastInput + HOME_AWAY_AFTER_MS - Date.now()),
  );
}

/** Ten minutes without input: he is away. */
function check(current: Watch) {
  if (watch !== current || current.story.away) return;
  if (Date.now() - current.lastInput < HOME_AWAY_AFTER_MS) {
    schedule(current);
    return;
  }
  current.record = homeAwayLeave(current.record, current.lastInput);
  current.writtenAt = Date.now();
  write(current.key, current.record);
  current.story = {
    away: true,
    backAt: current.story.backAt,
    since: current.record.since,
  };
  publish();
}

/** He did something, at `at`: here; back, if he was away. */
function heard(current: Watch, at: number) {
  if (at <= current.lastInput) return;
  const back = current.story.away;
  if (!back && at - current.lastInput < HEARD_EVERY_MS) return;
  current.lastInput = at;
  if (back) {
    current.story = { ...current.story, away: false, backAt: at };
    schedule(current);
    publish();
  }
  if (at - current.writtenAt >= HOME_AWAY_WRITE_EVERY_MS) keep(current, at);
}

/**
 * Starts hearing him for one community, in this window. The window that
 * keeps the story (`main`) also says when he is away and when he came back,
 * and hears input in the others through what they keep. Returns how to
 * stop.
 */
export function startHomeAway(
  community: string,
  { main }: { main: boolean },
): () => void {
  resetHomeAway();
  const key = `${KEY_PREFIX}${community}`;
  const now = Date.now();
  const record = main
    ? homeAwayStart(read(key), now)
    : (read(key) ?? { lastHere: now, looked: false, since: now });
  const current: Watch = {
    key,
    lastInput: now,
    main,
    record,
    stop: () => undefined,
    story: { away: false, backAt: now, since: record.since },
    timer: undefined,
    writtenAt: now,
  };
  if (main) write(key, record);
  else keep(current, now);

  const onInput = () => heard(current, Date.now());
  // Another window kept a later time: he was here there.
  const onKept = (event: StorageEvent) => {
    if (event.key !== key) return;
    const kept = homeAwayParse(event.newValue);
    if (kept) heard(current, Math.min(kept.lastHere, Date.now()));
  };
  const options = { capture: true, passive: true } as const;
  const kinds = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
  for (const kind of kinds) window.addEventListener(kind, onInput, options);
  if (main) window.addEventListener("storage", onKept);
  current.stop = () => {
    clearTimeout(current.timer);
    for (const kind of kinds)
      window.removeEventListener(kind, onInput, options);
    if (main) window.removeEventListener("storage", onKept);
  };
  watch = current;
  if (main) schedule(current);
  publish();
  return () => {
    if (watch === current) resetHomeAway();
  };
}

/** Home was on screen in the front window, with its sections drawn, while
 *  he was here: he has looked. */
export function homeAwayLooked() {
  const current = watch;
  if (!current?.main || current.story.away || current.record.looked) return;
  current.record = { ...current.record, looked: true };
  write(current.key, current.record);
}

/** The story, while it is being kept in this window; null when it is not
 *  (Home's switch off, or another window). */
export function homeAwayStory(): HomeAwayStory | null {
  return watch?.main ? watch.story : null;
}

/** For `useSyncExternalStore`: told when the story changes. */
export function subscribeHomeAway(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Stops hearing him and forgets the community's story in memory (what is
 *  kept on this Mac stays): on a community switch, and when Home's switch
 *  goes off. */
export function resetHomeAway() {
  const current = watch;
  if (!current) return;
  watch = null;
  current.stop();
  publish();
}
