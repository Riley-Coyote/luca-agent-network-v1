import { FollowedTag } from "@/features/capabilities/ui/FollowedTag";
import type { FollowedWords } from "@/features/capabilities/lib/followedWords";

/**
 * The rail's small signals after a home's or a row's name: a status, a
 * resident at work, an unread dot. Kept apart from the rail's layout.
 */

/** A status the agent is in, not work in progress: no ellipsis. */
export function StatusLabel({ children }: { children: string }) {
  return <span className="luca-rail-status text-2xs">{children}</span>;
}

/** Residents at work in a home's conversations. */
export function WorkingLabel({ count }: { count: number }) {
  return (
    <span className="luca-rail-working text-2xs">
      {count > 1 ? `${count} working` : "working"}
    </span>
  );
}

export function UnreadDot() {
  return (
    <span
      aria-hidden
      className="luca-rail-dot luca-signal-dot motion-enter-signal"
    />
  );
}

/** A task's state under its app: the mapping's short form (WP-80). */
export function RailTag({
  testId,
  words,
}: {
  testId?: string;
  words: FollowedWords;
}) {
  return (
    <FollowedTag
      className="luca-rail-tag text-2xs"
      form="short"
      testId={testId}
      words={words}
    />
  );
}
