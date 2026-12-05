/**
 * A question or an approval a resident is waiting on you for (WP-82), in the
 * words every place says it: Needs you, the card in its conversation, the one
 * desktop notification, and every line that would otherwise say the resident
 * is working. Pure, so each rule and each sentence is unit-tested under node.
 *
 * The time is the desktop's own stamp from when it raised the card; nothing
 * here counts down, because the card waits for you, not against you.
 */

/** A question to answer, or an approval to give. */
export type WaitingKind = "question" | "permission";

/** One card open right now, as the lists that hold it say. */
export type OpenCard = {
  pendingId: string;
  kind: WaitingKind;
  /** Lowercase. */
  residentPubkey: string;
  conversationId: string;
  /** When the desktop raised the card (unix ms), when it said. */
  askedAtMs?: number;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function validStamp(at: number | null | undefined): at is number {
  return typeof at === "number" && Number.isFinite(at) && at > 0;
}

/**
 * Needs you's note for a card: how long it has waited. "now" for its first
 * minute (and when the card carries no stamp, as every live ask said before),
 * then "Waiting 12 min", then whole hours: "Waiting 3 hours".
 */
export function waitingFor(
  askedAtMs: number | null | undefined,
  nowMs: number,
): string {
  if (!validStamp(askedAtMs)) return "now";
  const waited = Math.max(0, nowMs - askedAtMs);
  if (waited < MINUTE_MS) return "now";
  if (waited < HOUR_MS) return `Waiting ${Math.floor(waited / MINUTE_MS)} min`;
  const hours = Math.floor(waited / HOUR_MS);
  return `Waiting ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/**
 * The card in its conversation says when it was asked, small, once it is
 * more than a minute old: "Asked 2:14 PM", or on another day "Asked 3 Dec,
 * 2:14 PM" as the locale writes it. Null in its first minute or without a
 * stamp.
 */
export function askedAt(
  askedAtMs: number | null | undefined,
  nowMs: number,
  locale?: string,
): string | null {
  if (!validStamp(askedAtMs)) return null;
  if (nowMs - askedAtMs <= MINUTE_MS) return null;
  const at = new Date(askedAtMs);
  const sameDay = at.toDateString() === new Date(nowMs).toDateString();
  const when = new Intl.DateTimeFormat(
    locale,
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { day: "numeric", hour: "numeric", minute: "2-digit", month: "short" },
  ).format(at);
  return `Asked ${when}`;
}

/** What a resident's working line says while it waits on you here. */
export function waitingLine(kind: WaitingKind): string {
  return kind === "question"
    ? "Waiting for your answer"
    : "Waiting for your OK";
}

/** The one quiet pointer on a resident's working line when its open card is
 *  in another conversation. */
export function waitingElsewhere(
  kind: WaitingKind,
  conversation: string,
): string {
  return kind === "question"
    ? `Has a question waiting in ${conversation}`
    : `Needs your OK in ${conversation}`;
}

/**
 * The one desktop notification for a card. Never the question's words, the
 * tool's name or a command: only who asks, what kind of ask, and where.
 */
export function waitingNotification(
  kind: WaitingKind,
  name: string,
  conversation: string,
): { title: string; body: string } {
  return {
    body: `Waiting for your answer in ${conversation}`,
    title:
      kind === "question" ? `${name} has a question` : `${name} needs your OK`,
  };
}

/** What decides whether a new card gets its one notification. */
export type WaitingNotifyInput = {
  /** This card was already considered (shown or not): never twice. */
  alreadyConsidered: boolean;
  /** The card is still open when the notification would show. */
  stillOpen: boolean;
  /** The same switches a direct message obeys. */
  desktopEnabled: boolean;
  directMessageAlertsEnabled: boolean;
  conversationMuted: boolean;
  /** The app is in front (its window has focus). */
  appInFront: boolean;
  /** The conversation on screen, if any. */
  viewingConversationId: string | null;
  conversationId: string;
};

/**
 * One notification per card, only when you are not already looking at it:
 * the app is not in front, or another conversation is on screen. Off when
 * direct-message notifications are off or this conversation is muted, and
 * never for a card answered before it could show.
 */
export function shouldNotifyWaitingCard(input: WaitingNotifyInput): boolean {
  if (input.alreadyConsidered || !input.stillOpen) return false;
  if (!input.desktopEnabled || !input.directMessageAlertsEnabled) return false;
  if (input.conversationMuted) return false;
  const looking =
    input.appInFront && input.viewingConversationId === input.conversationId;
  return !looking;
}

/**
 * The card a resident is waiting on you for, here or elsewhere: `here` when
 * it is in this conversation, else `elsewhere` (the oldest), so a working
 * line in another conversation can point to it. A resident holds one card at
 * a time today.
 */
export function cardFor(
  cards: readonly OpenCard[],
  residentPubkey: string | null | undefined,
  conversationId: string | null | undefined,
): { here: OpenCard | null; elsewhere: OpenCard | null } {
  if (!residentPubkey) return { elsewhere: null, here: null };
  const resident = residentPubkey.toLowerCase();
  const own = cards.filter((card) => card.residentPubkey === resident);
  const here =
    own.find((card) => card.conversationId === conversationId) ?? null;
  if (here) return { elsewhere: null, here };
  const elsewhere =
    [...own].sort(
      (a, b) =>
        (a.askedAtMs ?? Number.POSITIVE_INFINITY) -
        (b.askedAtMs ?? Number.POSITIVE_INFINITY),
    )[0] ?? null;
  return { elsewhere, here: null };
}
