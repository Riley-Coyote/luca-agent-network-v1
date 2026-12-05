import * as React from "react";

import type { PendingManagedInput } from "@/shared/api/managedInputs";
import type { PendingManagedPermission } from "@/shared/api/types";
import { cardFor, type OpenCard } from "@/shared/lib/waitingOnYou";

/**
 * Every question and approval open right now, as one app-wide list (WP-82),
 * so each line that would say a resident is working can say it waits on you
 * instead, without each reading the desktop's lists again. The one notifier
 * (`useWaitingCardNotifications`, mounted once in the shell) publishes it.
 *
 * Module-level and community-scoped: `resetWaitingOnYouStore` runs in
 * `resetCommunityState`.
 */

const EMPTY: readonly OpenCard[] = [];
let cards: readonly OpenCard[] = EMPTY;
const listeners = new Set<() => void>();
/** Cards already considered for their one notification, shown or not. */
const considered = new Set<string>();
/** Whether the lists' first answer has been taken as already told. */
let seeded = false;
/**
 * Click ids of waiting-card notifications, each to the card it opens. A
 * notification carries only this random id, never the card's own id (for an
 * approval that is a digest of the request). In memory only.
 */
const notificationCards = new Map<string, string>();
/** A long session's old ids go first; no one clicks that many back. */
const MAX_NOTIFICATION_IDS = 256;

function emit() {
  for (const listener of listeners) listener();
}

function sameCards(a: readonly OpenCard[], b: readonly OpenCard[]) {
  return (
    a.length === b.length &&
    a.every(
      (card, index) =>
        card.pendingId === b[index]?.pendingId &&
        card.askedAtMs === b[index]?.askedAtMs,
    )
  );
}

/** The open cards from the two lists that hold them, in one shape. */
export function openCardsOf(
  permissions: readonly PendingManagedPermission[],
  questions: readonly PendingManagedInput[],
): OpenCard[] {
  return [
    ...permissions.map(
      (pending): OpenCard => ({
        askedAtMs: pending.askedAtMs,
        conversationId: pending.request.conversationId,
        kind: "permission",
        pendingId: pending.pendingId,
        residentPubkey: pending.request.residentPubkey.toLowerCase(),
      }),
    ),
    ...questions.map(
      (pending): OpenCard => ({
        askedAtMs: pending.askedAtMs,
        conversationId: pending.request.conversationId,
        kind: "question",
        pendingId: pending.pendingId,
        residentPubkey: pending.request.residentPubkey.toLowerCase(),
      }),
    ),
  ];
}

/** Replace the open cards; readers re-render only when they changed. */
export function publishOpenCards(next: readonly OpenCard[]) {
  if (sameCards(cards, next)) return;
  cards = next.length === 0 ? EMPTY : next;
  emit();
}

/**
 * The cards that are new since last asked, each marked considered so it is
 * never handed out again. The first call only marks what is already open:
 * those cards told you when they appeared (cards are app-wide, so they are
 * still open after a community switch).
 */
export function takeNewCards(open: readonly OpenCard[]): OpenCard[] {
  if (!seeded) {
    seeded = true;
    for (const card of open) considered.add(card.pendingId);
    return [];
  }
  const fresh = open.filter((card) => !considered.has(card.pendingId));
  for (const card of fresh) considered.add(card.pendingId);
  return fresh;
}

/** A fresh random id for one notification's click, mapped to its card. */
export function notificationIdFor(pendingId: string): string {
  const id = crypto.randomUUID();
  notificationCards.set(id, pendingId);
  while (notificationCards.size > MAX_NOTIFICATION_IDS) {
    const oldest = notificationCards.keys().next().value;
    if (oldest === undefined) break;
    notificationCards.delete(oldest);
  }
  return id;
}

/** The card a notification's click id opens, if it is still known. */
export function cardForNotification(id: string): string | null {
  return notificationCards.get(id) ?? null;
}

/** Forget every open card, which were considered, and every click id
 * (community switch). */
export function resetWaitingOnYouStore() {
  cards = EMPTY;
  considered.clear();
  seeded = false;
  notificationCards.clear();
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot() {
  return cards;
}

/** Every open card, live. */
export function useOpenCards(): readonly OpenCard[] {
  return React.useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * The id of the open card that concerns one resident in one conversation, or
 * null: one primitive, so a card opening or closing re-renders only the rows
 * whose answer changed, never every row that reads it (a timeline row reads
 * this, not the whole set).
 */
export function useWaitingCardId(
  residentPubkey: string | null | undefined,
  conversationId: string | null | undefined,
): string | null {
  const read = React.useCallback(
    () =>
      residentPubkey
        ? (cardFor(cards, residentPubkey, conversationId).here?.pendingId ??
          null)
        : null,
    [residentPubkey, conversationId],
  );
  return React.useSyncExternalStore(subscribe, read, read);
}

/**
 * One open card by its id, read once, without subscribing: a card's kind
 * never changes for its id, and whoever holds the id re-renders when it
 * changes.
 */
export function openCardById(pendingId: string | null): OpenCard | null {
  if (!pendingId) return null;
  return cards.find((card) => card.pendingId === pendingId) ?? null;
}
