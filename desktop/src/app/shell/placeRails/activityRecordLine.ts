import type { ProvenanceRecord } from "@/features/provenance/lib/provenanceRecord";
import type { SearchHit } from "@/shared/api/types";
import { normalizePubkey } from "@/shared/lib/pubkey";

/**
 * One signed record as All activity says it (WP-34, Decided 10), shared
 * with Home's "While you were away" (WP-69): who did what, and under it to
 * what, where, and whether its signature failed; and where it opens.
 */
export type ActivityRecordLine = {
  /** When it happened (ms). */
  at: number;
  /** Who signed it. */
  author: string;
  title: string;
  summary?: string;
  /** Where it opens: its message, in its room; null without a room. */
  hit: SearchHit | null;
};

/** A sentence's first word lowered, to follow a name: "Posted a message"
 *  under Luca reads "Luca posted a message". */
function following(verb: string) {
  return verb.charAt(0).toLocaleLowerCase() + verb.slice(1);
}

/** A name as All activity says it: an agent on this Mac by its own name,
 *  anyone else as the side conversations name them. */
export function activityNameOf(
  agents: readonly { pubkey: string; name: string }[],
  nameOf: (pubkey: string) => string,
) {
  const nameByKey = new Map(
    agents.map((agent) => [normalizePubkey(agent.pubkey), agent.name]),
  );
  return (pubkey: string) => nameByKey.get(pubkey) ?? nameOf(pubkey);
}

export function activityRecordLine(
  record: ProvenanceRecord,
  nameOf: (pubkey: string) => string,
  roomOf: (conversationId: string) => string,
): ActivityRecordLine {
  const author = normalizePubkey(record.event.pubkey);
  const room = record.channelId ? roomOf(record.channelId) : "";
  return {
    at: record.createdAt * 1000,
    author,
    hit: record.channelId
      ? {
          channelId: record.channelId,
          channelName: room || null,
          content: record.event.content,
          createdAt: record.createdAt,
          eventId: record.event.id,
          kind: record.event.kind,
          pubkey: record.event.pubkey,
          score: 0,
        }
      : null,
    summary:
      [
        record.object,
        room,
        record.verification === "failed" ? "signature failed" : null,
      ]
        .filter(Boolean)
        .join(" · ") || undefined,
    title: `${nameOf(author)} ${following(record.verb)}`,
  };
}
