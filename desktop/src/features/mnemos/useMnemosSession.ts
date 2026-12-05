import * as React from "react";

import type { Ask, Send } from "./adapt";
import { codeOf, mnemosPlace, type PlaceRequest, type PlaceWrite } from "./api";
import { type Hold, placeClock } from "./placeClock";

/** How the mind in view stands with the place. */
export type SessionPhase =
  | { kind: "opening" }
  | { kind: "open" }
  /** The person said not to show it: nothing was read. */
  | { kind: "declined" }
  | { kind: "failed"; code: string };

/** Answers that end what the card can show, until the person acts. */
const ENDING = new Set([
  "mind_changed",
  "mind_unavailable",
  "mnemos_unavailable",
  "mnemos_too_old",
  "mnemos_timeout",
  "mnemos_failed",
]);

/** Whether the window is on screen (`visibilityState`). Losing focus alone
 *  keeps it visible. */
export function useWindowVisible(): boolean {
  return React.useSyncExternalStore(
    (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    () => document.visibilityState === "visible",
    () => true,
  );
}

const SHOWN: Hold = { visible: true, hold: 1 };

/** Whether the window is on screen now, as `useWindowVisible` reads it:
 *  asked at the moment it matters, not remembered from a render. */
function onScreen(): boolean {
  return document.visibilityState === "visible";
}

/**
 * While mounted, `letGo` runs each time the app's native side says the
 * window has been hidden two minutes (its own timer, which runs even when a
 * hidden page's are slowed). The word carries nothing, so a stray or
 * repeated one can only let go.
 */
export function useHiddenLimit(letGo: () => void) {
  const latest = React.useRef(letGo);
  latest.current = letGo;
  React.useEffect(() => {
    let mounted = true;
    let stop: (() => void) | null = null;
    mnemosPlace
      .onHiddenLimit(() => {
        if (mounted) latest.current();
      })
      .then(
        (unlisten) => {
          if (mounted) stop = unlisten;
          else unlisten();
        },
        () => {},
      );
    return () => {
      mounted = false;
      stop?.();
    };
  }, []);
}

/**
 * The place's one clock (`placeClock.ts`), for as long as the place is
 * shown: whether the window is on screen, and which holding is current
 * (null once hidden two minutes, by its own timer or by the app's native
 * side saying so). Leaving the place ends it, and with it everything held.
 */
export function usePlaceClock(): Hold {
  const [clock] = React.useState(() =>
    placeClock({
      visible: () => document.visibilityState === "visible",
      now: () => Date.now(),
      later: (run, ms) => setTimeout(run, ms),
      cancel: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    }),
  );
  React.useEffect(() => {
    document.addEventListener("visibilitychange", clock.look);
    clock.look();
    return () => {
      document.removeEventListener("visibilitychange", clock.look);
      clock.stop();
    };
  }, [clock]);
  // The native side's word that two hidden minutes are up: whichever comes
  // first, it or the clock's own timer, lets go; the other does nothing.
  useHiddenLimit(clock.letGoNow);
  return React.useSyncExternalStore(
    clock.subscribe,
    clock.snapshot,
    () => SHOWN,
  );
}

/**
 * The mind in view, opened through the person's own `mnemos interface`: a
 * mind a resident remembers with opens unasked, any other is asked about
 * once, natively. The process ends when the place is left (here), after the
 * window has been hidden two minutes, and at app exit (both in Rust). A read
 * that finds the process ended opens it again, once, without asking twice,
 * and only while the window is on screen: hidden, it fails as it would once
 * the place was left, so nothing reads the mind until the window is shown.
 */
export function useMnemosSession(mindId: string) {
  const [phase, setPhase] = React.useState<SessionPhase>({ kind: "opening" });
  const [attempt, setAttempt] = React.useState({ n: 0, askAgain: false });
  const live = React.useRef(true);
  const reopening = React.useRef<Promise<boolean> | null>(null);
  const visible = useWindowVisible();

  React.useEffect(() => {
    live.current = true;
    let current = true;
    setPhase({ kind: "opening" });
    mnemosPlace.open(mindId, attempt.askAgain).then(
      (shown) => {
        if (!current) {
          // Answered after the place was left: end what it started.
          void mnemosPlace.close();
          return;
        }
        setPhase(shown ? { kind: "open" } : { kind: "declined" });
      },
      (error) => {
        if (current) setPhase({ kind: "failed", code: codeOf(error) });
      },
    );
    return () => {
      current = false;
      live.current = false;
      void mnemosPlace.close();
    };
  }, [mindId, attempt]);

  React.useEffect(() => {
    void mnemosPlace.shown(visible);
  }, [visible]);

  const ask: Ask = React.useCallback(
    async (request: PlaceRequest) => {
      const settle = (error: unknown): never => {
        const code = codeOf(error);
        if (ENDING.has(code) && live.current)
          setPhase({ kind: "failed", code });
        throw error;
      };
      try {
        return await mnemosPlace.read(mindId, request);
      } catch (error) {
        if (codeOf(error) !== "not_open" || !live.current || !onScreen())
          return settle(error);
      }
      try {
        // A reopen begun on screen finishes its one read even if the window
        // hides meanwhile; the native limit from that opening bounds it.
        reopening.current ??= mnemosPlace.open(mindId, false).finally(() => {
          reopening.current = null;
        });
        if (!(await reopening.current)) {
          if (live.current) setPhase({ kind: "declined" });
          throw new Error("not_open");
        }
        return await mnemosPlace.read(mindId, request);
      } catch (error) {
        return settle(error);
      }
    },
    [mindId],
  );

  // A write never touches the card's phase: whatever goes wrong, the room
  // stays and so does what the person typed. One the app had closed (it was
  // never sent) is sent once after opening again, on screen only; nothing
  // else is retried.
  const send: Send = React.useCallback(
    async (write: PlaceWrite) => {
      try {
        return await mnemosPlace.write(mindId, write);
      } catch (error) {
        if (codeOf(error) !== "not_open" || !live.current || !onScreen())
          throw error;
      }
      reopening.current ??= mnemosPlace.open(mindId, false).finally(() => {
        reopening.current = null;
      });
      if (!(await reopening.current)) throw new Error("not_open");
      return await mnemosPlace.write(mindId, write);
    },
    [mindId],
  );

  const retry = React.useCallback((askAgain = false) => {
    setAttempt((before) => ({ n: before.n + 1, askAgain }));
  }, []);

  return { phase, ask, send, retry, visible };
}
