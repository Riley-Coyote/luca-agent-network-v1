import {
  probeModelReachability,
  type ModelReachability,
} from "@/shared/api/modelReachability";
import type {
  ManagedModelUnreachable,
  ManagedPresentationTurn,
} from "@/features/messages/managedPresentationTypes";

/**
 * WHEN THE MODEL CAN'T BE REACHED, THE DESKTOP SAYS SO — AND ONLY WHAT IT CHECKED.
 *
 * Claude's adapter drops its runtime's retry notices, so a turn whose model is
 * out of reach looks, from here, exactly like a long think: liveness every ten
 * seconds and nothing else, for as long as the runtime keeps retrying. The row
 * said "thinking" the whole time.
 *
 * So the desktop checks for itself. A turn in flight that has had nothing but
 * liveness for {@link MANAGED_MODEL_SILENCE_MS} is silent; while it stays
 * silent this Mac tests, every {@link MANAGED_MODEL_CHECK_INTERVAL_MS}, whether
 * it can open a connection to that resident's model. One failed test is
 * confirmed by a second {@link MANAGED_MODEL_CONFIRM_MS} later before anything
 * is shown. The first test that succeeds, or the first frame that is not
 * liveness, takes the words away again.
 *
 * Nothing here can block or slow a turn: a test runs off the paint path, an
 * answer that arrives after a real frame is ignored, and a test that hangs or
 * throws leaves the row exactly as it was. Every watch belongs to one turn and
 * goes with it; nothing is carried to the next.
 */

/** Liveness-only time before a turn counts as silent. */
export const MANAGED_MODEL_SILENCE_MS = 15_000;
/** Time between tests while a turn stays silent. */
export const MANAGED_MODEL_CHECK_INTERVAL_MS = 15_000;
/** A failed test is confirmed this long after it, before anything shows. */
export const MANAGED_MODEL_CONFIRM_MS = 5_000;
/** A turn that fails this soon after the words cleared still says why. */
export const MANAGED_MODEL_ENDING_GRACE_MS = 30_000;

export type ManagedModelReachabilityProbe = (
  residentPubkey: string,
) => Promise<ModelReachability>;

/** What the watcher needs from the store, and nothing more. */
export type ManagedModelReachabilityHost = {
  turn: (uiKey: string) => ManagedPresentationTurn | null;
  /** Show (or, with null, clear) the words on this turn's row. */
  apply: (uiKey: string, value: ManagedModelUnreachable | null) => void;
};

type Watch = {
  residentPubkey: string;
  nextCheckAt: number;
  failures: number;
  /** Bumped by every frame that is not liveness: older answers are void. */
  generation: number;
  /** Only the latest test's answer counts, so a hung one cannot hold a turn. */
  checkId: number;
  shown: ManagedModelUnreachable | null;
  /** The words most recently taken away, and when — for an honest ending. */
  cleared: { at: number; value: ManagedModelUnreachable } | null;
};

/** In flight and waiting on its model: the only turns ever tested. */
function waitingOnModel(turn: ManagedPresentationTurn | null): boolean {
  return (
    turn !== null &&
    turn.deadlineAt !== null &&
    turn.finalMessageId === null &&
    (turn.phase === "thinking" ||
      turn.phase === "working" ||
      turn.phase === "writing")
  );
}

/** The command's answer crosses a process boundary; read it defensively. */
function readAnswer(value: unknown): ModelReachability | null {
  if (!value || typeof value !== "object") return null;
  const { status, provider } = value as Record<string, unknown>;
  if (
    status !== "reachable" &&
    status !== "unreachable" &&
    status !== "unknown"
  ) {
    return null;
  }
  return {
    status,
    provider:
      typeof provider === "string" && provider.trim().length > 0
        ? provider.trim()
        : null,
  };
}

export class ManagedModelReachabilityWatcher {
  private readonly watches = new Map<string, Watch>();
  private timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private probe: ManagedModelReachabilityProbe = probeModelReachability;
  private readonly host: ManagedModelReachabilityHost;

  constructor(host: ManagedModelReachabilityHost) {
    this.host = host;
  }

  /** A turn was seeded: its silence starts now. */
  watch(uiKey: string, residentPubkey: string, now: number): void {
    if (this.watches.has(uiKey)) return;
    this.watches.set(uiKey, {
      residentPubkey,
      nextCheckAt: now + MANAGED_MODEL_SILENCE_MS,
      failures: 0,
      generation: 0,
      checkId: 0,
      shown: null,
      cleared: null,
    });
    this.schedule();
  }

  /**
   * A frame that is not liveness: the turn is plainly reaching its model.
   * Silence starts over, any test in flight stops counting, and the words —
   * if they were showing — are remembered as just cleared. The caller writes
   * the cleared state onto the turn it is already publishing.
   */
  noteFrame(uiKey: string, now: number): void {
    const watch = this.watches.get(uiKey);
    if (!watch) return;
    if (watch.shown) watch.cleared = { at: now, value: watch.shown };
    watch.shown = null;
    watch.failures = 0;
    watch.generation += 1;
    watch.nextCheckAt = now + MANAGED_MODEL_SILENCE_MS;
    this.schedule();
  }

  /**
   * What a turn failing right now should say about its model: the words if
   * they are showing, or if they cleared within the grace window.
   */
  endingFor(uiKey: string, now: number): ManagedModelUnreachable | null {
    const watch = this.watches.get(uiKey);
    if (!watch) return null;
    if (watch.shown) return watch.shown;
    if (
      watch.cleared &&
      now - watch.cleared.at <= MANAGED_MODEL_ENDING_GRACE_MS
    )
      return watch.cleared.value;
    return null;
  }

  forget(uiKey: string): void {
    if (!this.watches.delete(uiKey)) return;
    this.schedule();
  }

  reset(): void {
    this.watches.clear();
    if (this.timer !== null) globalThis.clearTimeout(this.timer);
    this.timer = null;
  }

  setProbeForTests(probe: ManagedModelReachabilityProbe | null): void {
    this.probe = probe ?? probeModelReachability;
  }

  private schedule(): void {
    if (this.timer !== null) globalThis.clearTimeout(this.timer);
    this.timer = null;
    let nearest: number | null = null;
    for (const watch of this.watches.values()) {
      if (nearest === null || watch.nextCheckAt < nearest)
        nearest = watch.nextCheckAt;
    }
    if (nearest === null) return;
    this.timer = globalThis.setTimeout(
      () => this.run(),
      Math.max(0, nearest - Date.now()),
    );
  }

  private run(): void {
    this.timer = null;
    const now = Date.now();
    for (const [uiKey, watch] of this.watches) {
      if (watch.nextCheckAt > now) continue;
      // Provisional: a failed answer brings the confirming test forward.
      watch.nextCheckAt = now + MANAGED_MODEL_CHECK_INTERVAL_MS;
      if (!waitingOnModel(this.host.turn(uiKey))) continue;
      watch.checkId += 1;
      const checkId = watch.checkId;
      const generation = watch.generation;
      let answer: Promise<ModelReachability>;
      try {
        answer = this.probe(watch.residentPubkey);
      } catch {
        continue;
      }
      // A failed call is no evidence either way: the row stays as it was.
      Promise.resolve(answer).then(
        (value) => this.answer(uiKey, checkId, generation, value),
        () => undefined,
      );
    }
    this.schedule();
  }

  private answer(
    uiKey: string,
    checkId: number,
    generation: number,
    value: unknown,
  ): void {
    const watch = this.watches.get(uiKey);
    if (
      !watch ||
      watch.checkId !== checkId ||
      watch.generation !== generation ||
      !waitingOnModel(this.host.turn(uiKey))
    ) {
      return;
    }
    const result = readAnswer(value);
    if (!result) return;
    const now = Date.now();
    if (result.status === "reachable") {
      watch.failures = 0;
      if (watch.shown) {
        watch.cleared = { at: now, value: watch.shown };
        watch.shown = null;
        this.host.apply(uiKey, null);
      }
    } else if (result.status === "unreachable") {
      watch.failures += 1;
      if (!watch.shown && watch.failures === 1) {
        watch.nextCheckAt = now + MANAGED_MODEL_CONFIRM_MS;
      } else if (!watch.shown) {
        watch.shown = { provider: result.provider };
        this.host.apply(uiKey, watch.shown);
      }
    } else if (!watch.shown) {
      // `unknown` never changes the screen; it only breaks a pending pair.
      watch.failures = 0;
    }
    this.schedule();
  }
}
