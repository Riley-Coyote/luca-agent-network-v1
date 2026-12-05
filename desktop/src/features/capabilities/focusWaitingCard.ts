/**
 * Bringing a waiting question or approval's card into view (WP-82), for a
 * notification's click and a working line's pointer alike.
 */

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** How long a clicked notification looks for its card to be drawn. */
const FIND_CARD_FOR_MS = 5_000;

/**
 * After its conversation has opened: bring the card into view and focus its
 * first answer. A card already answered or let go is simply not there, and
 * the conversation alone is the right place to land.
 */
export function focusWaitingCard(pendingId: string) {
  if (typeof document === "undefined") return;
  const until = Date.now() + FIND_CARD_FOR_MS;
  let unfolded = false;
  const look = () => {
    const card = document.querySelector<HTMLElement>(
      `[data-pending-id="${CSS.escape(pendingId)}"]`,
    );
    if (!card) {
      if (Date.now() < until) window.setTimeout(look, 100);
      return;
    }
    // A conversation's asks may be folded away under "Needs you": show them
    // first, through the room's own control, then look again.
    const stack = card.closest<HTMLElement>('[data-testid="room-stack"]');
    if (stack?.hasAttribute("data-folded") && !unfolded) {
      unfolded = true;
      stack.querySelector<HTMLElement>('[data-testid="pending-held"]')?.click();
      window.setTimeout(look, 50);
      return;
    }
    const still =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView({
      behavior: still ? "auto" : "smooth",
      block: "center",
    });
    (card.querySelector<HTMLElement>(FOCUSABLE) ?? card).focus({
      preventScroll: true,
    });
  };
  look();
}
