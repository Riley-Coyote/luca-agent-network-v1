import type { ManagedTurnActivityStep } from "@/features/messages/managedPresentationTypes";

export type ConversationActivityState =
  | "waking"
  | "thinking"
  | "working"
  | "writing"
  | "finalizing"
  /** The answer landed; only the record of the work it took remains. */
  | "settled"
  | "stopping"
  | "stopped"
  | "interrupted"
  | "needs-attention";

export type ActivityShelfRetryTarget = {
  residentPubkey: string;
  uiKey: string;
};

export type ActivityShelfPresentationPhase =
  | ConversationActivityState
  | "failed"
  | "needs_attention";

export type ActivityStopSettlement = "stopped" | "ambiguous" | "failed";

export type ActivityStopOutcome = {
  result: ActivityStopSettlement;
  state: ConversationActivityState;
};

export type ActivityAnnouncementItem = {
  name: string;
  state: ConversationActivityState;
};

export type ActivityShelfSlotState = {
  /** Stable visible positions. A null entry is intentionally left empty. */
  slots: Array<string | null>;
  /** Activation order for the complete activity disclosure. */
  order: string[];
  /** Highest visible population in this batch; never shrinks mid-batch. */
  capacity: number;
};

export const EMPTY_ACTIVITY_SHELF_SLOTS: ActivityShelfSlotState = {
  slots: [null, null, null],
  order: [],
  capacity: 0,
};

export function isTerminalConversationActivity(
  state: ConversationActivityState,
): boolean {
  return (
    state === "stopped" ||
    state === "interrupted" ||
    state === "needs-attention"
  );
}

export function conversationActivityLabel(
  state: ConversationActivityState,
): string {
  switch (state) {
    case "waking":
      return "Waking";
    case "thinking":
      return "Thinking";
    case "working":
      return "Working";
    case "writing":
      return "Writing";
    case "finalizing":
      return "Finalizing";
    case "settled":
      return "Done";
    case "stopping":
      return "Stopping";
    case "stopped":
      return "Stopped";
    case "interrupted":
      return "Interrupted after restart";
    case "needs-attention":
      return "Needs attention";
  }
}

/**
 * The compatibility working signal says only that a resident is active. It
 * cannot truthfully claim an internal thought phase. Exact presentation or
 * observer frames replace this neutral fallback as soon as they arrive.
 */
export function fallbackConversationActivityState(
  sessionReady: boolean,
): ConversationActivityState {
  return sessionReady ? "working" : "needs-attention";
}

/**
 * Resolve one resident's exact retry identity. Terminal state by itself is not
 * enough: observer and typing fallbacks have no process presentation to retry.
 */
export function activityShelfRetryTarget(
  presentationPhase: ActivityShelfPresentationPhase | null | undefined,
  residentPubkey: string,
  uiKey: string | null | undefined,
  hasTerminalFailure = false,
): ActivityShelfRetryTarget | null {
  const wireTerminal =
    presentationPhase === "failed" ||
    (presentationPhase === "needs_attention" && hasTerminalFailure);
  const conversationTerminal =
    presentationPhase !== "failed" &&
    presentationPhase !== "needs_attention" &&
    presentationPhase !== null &&
    presentationPhase !== undefined &&
    isTerminalConversationActivity(presentationPhase);
  const terminal = wireTerminal || conversationTerminal;
  if (!terminal || !uiKey) return null;
  return { residentPubkey, uiKey };
}

/**
 * Convert exact desktop cancellation settlements into one truthful shelf
 * outcome. An empty result means there was no cancellable managed dispatch; it
 * must never be presented as a successful stop.
 */
export function activityStopOutcome(
  settlements: readonly ActivityStopSettlement[],
): ActivityStopOutcome {
  if (settlements.length === 0 || settlements.includes("failed")) {
    return { result: "failed", state: "needs-attention" };
  }
  if (settlements.includes("ambiguous")) {
    return { result: "ambiguous", state: "needs-attention" };
  }
  return { result: "stopped", state: "stopped" };
}

/** Return only meaningful lifecycle deltas for the shelf's polite live region. */
export function activityAnnouncementDelta(
  previous: ReadonlyMap<string, ActivityAnnouncementItem>,
  current: ReadonlyMap<string, ActivityAnnouncementItem>,
): string {
  const announcements: string[] = [];
  for (const [key, item] of current) {
    const prior = previous.get(key);
    if (prior?.state === item.state) continue;
    if (item.state === "settled") {
      // The line no longer leaves when the answer arrives, so the departure
      // that used to carry this announcement never happens.
      announcements.push(`${item.name} replied`);
    } else if (item.state === "stopped") {
      announcements.push(`${item.name} stopped`);
    } else if (item.state === "interrupted") {
      announcements.push(`${item.name} was interrupted after restart`);
    } else if (item.state === "needs-attention") {
      announcements.push(`${item.name} failed`);
    } else if (item.state === "writing") {
      announcements.push(`${item.name} began writing`);
    } else if (!prior) {
      announcements.push(`${item.name} started`);
    }
  }
  for (const [key, item] of previous) {
    if (
      current.has(key) ||
      item.state === "stopped" ||
      item.state === "needs-attention"
    ) {
      continue;
    }
    announcements.push(`${item.name} replied`);
  }
  return announcements.join(". ");
}

/**
 * Reconciles active residents into three stable shelf positions.
 *
 * Residents already on screen keep their exact slot. When one leaves, the
 * oldest hidden resident takes only that vacated position; siblings never
 * slide sideways. `capacity` remembers the largest visible population until
 * the batch fully ends so completion cannot resize the remaining slots.
 */
export function reconcileActivityShelfSlots(
  previous: ActivityShelfSlotState,
  activeKeys: readonly string[],
): ActivityShelfSlotState {
  const uniqueActive = [...new Set(activeKeys)];
  if (uniqueActive.length === 0) {
    return EMPTY_ACTIVITY_SHELF_SLOTS;
  }

  const active = new Set(uniqueActive);
  const slots = Array.from({ length: 3 }, (_, index) => {
    const prior = previous.slots[index] ?? null;
    return prior && active.has(prior) ? prior : null;
  });
  const retained = new Set(slots.filter((key): key is string => key !== null));
  const order = [
    ...previous.order.filter((key) => active.has(key)),
    ...uniqueActive.filter((key) => !previous.order.includes(key)),
  ];

  for (const key of order) {
    if (retained.has(key)) continue;
    const emptyIndex = slots.indexOf(null);
    if (emptyIndex === -1) break;
    slots[emptyIndex] = key;
    retained.add(key);
  }

  return {
    slots,
    order,
    capacity: Math.max(previous.capacity, Math.min(3, uniqueActive.length)),
  };
}

export function activityShelfOverflow(state: ActivityShelfSlotState): string[] {
  const visible = new Set(
    state.slots.filter((key): key is string => key !== null),
  );
  return state.order.filter((key) => !visible.has(key));
}

/* -------------------------------------------------------------------------
 * How much the shelf says, and when.
 *
 * A wait is not one thing. Under a few seconds it is simply how long a thought
 * takes and narrating it is noise; past ten it is a silence the owner starts
 * to read as a hang; past thirty it is something the app should acknowledge
 * rather than keep presenting as ordinary.
 * ---------------------------------------------------------------------- */

/** The first word arrives almost immediately — the seconds right after a
 * send are when "did it hear me?" is loudest, so the phase word answers
 * at once instead of narrating only abnormal latency. (Was 3s; the feel
 * audit found that window near-silent.) */
export const ACTIVITY_PHASE_WORD_AFTER_MS = 300;
/** Duration is silent until a turn has taken a full minute. */
export const ACTIVITY_ELAPSED_AFTER_MS = 60_000;
/** Long enough that saying "still" is honest rather than fussy. */
export const ACTIVITY_LONG_WAIT_AFTER_MS = 30_000;

export type ActivityWaitTier = "indicator" | "phase" | "long";

export function activityWaitTier(elapsedMs: number): ActivityWaitTier {
  if (elapsedMs >= ACTIVITY_LONG_WAIT_AFTER_MS) return "long";
  if (elapsedMs >= ACTIVITY_PHASE_WORD_AFTER_MS) return "phase";
  return "indicator";
}

/**
 * How long until the line could say something different.
 *
 * Before the clock appears, the only thing that can change is which tier the
 * wait has reached — so the line sleeps to that boundary instead of waking
 * every second to repaint the same words. That is ten wasted renders per turn
 * in the ten seconds a resident is most likely to be streaming into the row
 * directly above it.
 *
 * Once duration is visible it changes only on whole-minute boundaries.
 */
export function nextActivityWaitChangeMs(elapsedMs: number): number {
  if (elapsedMs < ACTIVITY_PHASE_WORD_AFTER_MS) {
    return ACTIVITY_PHASE_WORD_AFTER_MS - elapsedMs;
  }
  if (elapsedMs < ACTIVITY_LONG_WAIT_AFTER_MS) {
    return ACTIVITY_LONG_WAIT_AFTER_MS - elapsedMs;
  }
  if (elapsedMs < ACTIVITY_ELAPSED_AFTER_MS) {
    return ACTIVITY_ELAPSED_AFTER_MS - elapsedMs;
  }
  return 60_000 - (elapsedMs % 60_000);
}

/**
 * Acknowledge the wait without inventing a new sentence for it. "Still" in
 * front of whatever the resident already said is true for a phase word and
 * for a rich label alike — "Still thinking", "Still reading MessageRow.tsx".
 */
export function activityLongWaitLabel(label: string): string {
  if (label.length === 0) return label;
  if (label.startsWith("Still ")) return label;
  return `Still ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

/**
 * The one line a collapsed shelf shows for a narrated run: whatever is running
 * now, or — once everything has settled — the last thing that ran.
 */
export function currentActivityStep(
  steps: readonly ManagedTurnActivityStep[],
): ManagedTurnActivityStep | null {
  if (steps.length === 0) return null;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.status === "active") return step;
  }
  return steps[steps.length - 1] ?? null;
}

// ── a room's stack (SHELL_BUILD.md WP-23) ─────────────────────────────────
// Under the frame, a room's asks and its current work are one stack between
// the timeline and the message box. These say how tall it may be and when it
// folds to its one line; ConversationRoomStack.tsx measures and draws it.

/** At rest the stack takes at most this share of the conversation's height
 *  (from the card's top to the message box), and scrolls inside beyond it. */
export const ROOM_STACK_REST_SHARE = 0.4;

/** Room kept between the stack and the card's top when it takes the whole
 *  height for a form, so it never meets the lip. */
export const ROOM_STACK_TOP_CLEARANCE = 12;

/** How far the body's scrolling edge fades (conversationAgentActivityShelf
 *  .css): a stack fitted to one ask leaves this much below it, so the fade
 *  falls on the next row, never on the ask's answers. */
export const ROOM_STACK_EDGE_FADE = 24;

/** What the owner last asked of the stack: nothing ("rest"), to see it, or to
 *  fold it. */
export type RoomStackMode = "rest" | "shown" | "hidden";

/** The stack's two heights, in px: its rest height, 40% of the conversation;
 *  and the whole height above the message box, for an open form. `conversation`
 *  is the card's top to the message box; `stackBottom` is how far the stack's
 *  bottom lies below the card's top; `above` is what else of the overlay sits
 *  over the stack (an exchange strip, a notice). While the conversation is
 *  empty and holds the message box in its middle (`empty`), there is nothing
 *  of it to keep in view, so the rest height is the whole height above. */
export function roomStackReach({
  above,
  conversation,
  empty = false,
  stackBottom,
}: {
  above: number;
  conversation: number;
  empty?: boolean;
  stackBottom: number;
}): { rest: number; whole: number } {
  const whole = Math.max(
    0,
    Math.floor(stackBottom - above - ROOM_STACK_TOP_CLEARANCE),
  );
  const rest = empty
    ? whole
    : Math.max(
        0,
        Math.min(whole, Math.floor(conversation * ROOM_STACK_REST_SHARE)),
      );
  return { rest, whole };
}

/**
 * The stack's resting height when its rows don't all fit. The stack never
 * ends through a line of text: it ends at a row's bottom, or just under the
 * first line of the row the rest height cuts (the peek), which says there is
 * more without giving up a row that fits whole.
 *
 * A row counts by what a reader can see: the stack is cut where the message
 * box begins, and `under` is how much of the stack's foot lies behind the
 * box (measured, never assumed). `rows` are the body's rows in order, each
 * with its top (from the top of the body's content), its height and where
 * its first line of text ends (`firstLine`, from the row's top; null when
 * unknown); `label` is the head above the body.
 *
 * - Every row fits whole: the rest height stands.
 * - Only the row the rest height cuts may peek, and only when its first line
 *   shows whole above the box; otherwise (or with no known first line) the
 *   stack ends at the bottom of the last whole row.
 * - The first row never peeks: where even it is cut, the rest height stands
 *   and the stack folds as before.
 *
 * Never taller than `rest`, and a fixed point: given its own result as
 * `rest`, with nothing else changed, it returns the same number.
 */
export function roomStackPeek({
  label,
  rest,
  rows,
  under = 0,
}: {
  label: number;
  rest: number;
  rows: readonly { top: number; height: number; firstLine?: number | null }[];
  under?: number;
}): number {
  const foot = Math.max(0, under);
  const cut = rows.findIndex(
    (row) => label + row.top + row.height + foot > rest,
  );
  const row = rows[cut];
  const above = rows[cut - 1];
  if (cut <= 0 || !row || !above) return rest;
  const ends = (bottom: number) =>
    Math.min(rest, Math.ceil(label + bottom + foot));
  const line = row.firstLine;
  if (
    line != null &&
    line > 0 &&
    line < row.height &&
    label + row.top + line + foot <= rest
  )
    return ends(row.top + line);
  return ends(above.top + above.height);
}

/** Whether the rest height can't hold its label and one whole ask. */
export function roomStackTooSmall({
  firstAsk,
  label,
  rest,
}: {
  firstAsk: number;
  label: number;
  rest: number;
}): boolean {
  return firstAsk > 0 && label + firstAsk > rest;
}

/** Folded to its one line ("Needs you · 2 · Show"): only while it holds asks,
 *  when the owner folded it, or, unless the owner asked to see it, while one
 *  exchange is focused (`held`) or the rest height can't hold one ask. */
export function roomStackFolded({
  askCount,
  held,
  mode,
  tooSmall,
}: {
  askCount: number;
  held: boolean;
  mode: RoomStackMode;
  tooSmall: boolean;
}): boolean {
  if (askCount === 0) return false;
  if (mode === "hidden") return true;
  if (mode === "shown") return false;
  return held || tooSmall;
}

/** The stack may take the whole height above the message box while a form is
 *  open. */
export function roomStackWhole({ formOpen }: { formOpen: boolean }): boolean {
  return formOpen;
}

/** Shown although the rest height can't hold one ask: the stack takes just
 *  the height of its label and that one ask (never more than the whole), so
 *  the ask shows whole and the newest message stays in view above it. */
export function roomStackFit({
  formOpen,
  mode,
  tooSmall,
}: {
  formOpen: boolean;
  mode: RoomStackMode;
  tooSmall: boolean;
}): boolean {
  return !formOpen && mode === "shown" && tooSmall;
}

/** How far to scroll the stack's body so an ask (its row and its open form)
 *  is in view: its top when it is taller than the body, else just enough. */
export function roomStackScrollDelta(
  item: { top: number; bottom: number },
  body: { top: number; bottom: number },
): number {
  if (item.bottom - item.top >= body.bottom - body.top)
    return item.top - body.top;
  if (item.top < body.top) return item.top - body.top;
  if (item.bottom > body.bottom) return item.bottom - body.bottom;
  return 0;
}
