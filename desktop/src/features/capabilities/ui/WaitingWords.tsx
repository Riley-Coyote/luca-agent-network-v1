import { useNow } from "@/shared/lib/useNow";
import { askedAt, waitingFor } from "@/shared/lib/waitingOnYou";

/** Often enough for minute words; nothing here counts seconds. */
const TICK_MS = 30_000;

/** Needs you's note for a question or approval: "now", then "Waiting 12
 *  min", then "Waiting 3 hours" (WP-82). */
export function WaitingNote({ askedAtMs }: { askedAtMs?: number }) {
  const now = useNow(TICK_MS);
  return (
    <span data-testid="needs-you-waiting">{waitingFor(askedAtMs, now)}</span>
  );
}

/** The card in its conversation says when it was asked, after its own words
 *  and as small, once it is more than a minute old (WP-82). */
export function AskedAtNote({ askedAtMs }: { askedAtMs?: number }) {
  const now = useNow(TICK_MS);
  const words = askedAt(askedAtMs, now);
  if (!words) return null;
  return <span data-testid="ask-asked-at">{` · ${words}`}</span>;
}
