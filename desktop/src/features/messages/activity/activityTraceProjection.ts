import type {
  ActivityTrace,
  ActivityTraceEntry,
  ActivityTraceLookup,
} from "./activityTraceTypes";
import type { TimelineMessage } from "../types";
import { managedDispatchReceiptIdFromTags } from "../managedPresentationProtocol";
import {
  resolveUserLabel,
  type UserProfileLookup,
} from "@/features/profile/lib/identity";
import { formatTime } from "../lib/dateFormatters";

const CONTROL_RECEIPTS = new Set([
  "Awareness paused.",
  "Background work paused.",
  "Background work disabled.",
  "Resident memory paused. Existing notes were not deleted.",
]);

/**
 * The host's line for a question or approval nobody answered in time
 * (`NO_ANSWER_IN_TIME` in managed_permission.rs, owner and room alike).
 */
export const NO_ANSWER_IN_TIME = "No answer in time";

/** Is this the host's own ran-out line, the same for the owner and the room? */
export function isRanOutLine(entry: ActivityTraceEntry): boolean {
  return (
    entry.kind === "permission" &&
    entry.text === NO_ANSWER_IN_TIME &&
    entry.roomText === NO_ANSWER_IN_TIME
  );
}

/**
 * Did this turn end because a question or an approval ran out (WP-82)? The
 * host ends such a turn as failed, and numbers the ran-out line with the last
 * sequence it had received, so the line can tie the step before it but
 * nothing received after it numbers lower. Ran out means: failed, the line is
 * on the trail, and no entry has a higher sequence than the line. A turn that
 * went on after a card ran out has later entries and keeps "failed". It reads
 * sequences only, never the order the list happens to be stored in.
 */
export function activityTraceRanOut(
  trace: Pick<ActivityTrace, "status" | "entries">,
): boolean {
  if (trace.status !== "failed") return false;
  return trace.entries.some(
    (line) =>
      isRanOutLine(line) &&
      trace.entries.every((entry) => entry.sequence <= line.sequence),
  );
}

/** Native, local control receipts are not resident replies or publication proof.
 * Accept only the closed host vocabulary, never arbitrary activity narration.
 */
export function companionControlReceiptText(
  trace: ActivityTrace,
): string | null {
  if (
    !trace.dispatchReceiptId.startsWith("companion-control:") ||
    trace.status !== "completed" ||
    trace.finalMessageId ||
    trace.endedAt === null ||
    trace.truncated ||
    trace.entries.length !== 1
  )
    return null;
  const entry = trace.entries[0];
  return entry.kind === "companion_control" &&
    entry.status === "done" &&
    entry.roomText === entry.text &&
    CONTROL_RECEIPTS.has(entry.text)
    ? entry.text
    : null;
}

/** Resolve only an exact managed key; never substitute a resident's latest turn. */
export function activityReceiptFromUiKey(
  uiKey: string | undefined,
  pubkey: string,
): string | null {
  const prefix = `managed:${pubkey.toLowerCase()}:`;
  return uiKey?.startsWith(prefix) ? uiKey.slice(prefix.length) || null : null;
}

export function activityTraceLookupForMessage(
  conversationId: string | null,
  message: TimelineMessage,
): ActivityTraceLookup | null {
  if (!conversationId || !message.pubkey || !message.isAgent) return null;
  const dispatchReceiptId =
    message.activityTraceReceiptId ??
    activityReceiptFromUiKey(
      message.managedPresentation?.uiKey,
      message.pubkey,
    ) ??
    managedDispatchReceiptIdFromTags(message.tags ?? []);
  return {
    conversationId,
    residentPubkey: message.pubkey.toLowerCase(),
    dispatchReceiptId,
    finalMessageId: message.managedPresentation
      ? message.managedPresentation.finalMessageId
      : message.activityTraceReceiptId
        ? null
        : message.id,
  };
}

/** Restore local work rows that have no signed reply (for example, a stopped turn). */
export function projectActivityTraceMessages(
  conversationId: string,
  messages: readonly TimelineMessage[],
  traces: readonly ActivityTrace[],
  profiles?: UserProfileLookup,
  personaIds?: ReadonlyMap<string, string | null>,
  surface: "timeline" | "thread" = "timeline",
): TimelineMessage[] {
  const projected = [...messages];
  const represented = new Set(
    messages.flatMap((message) => {
      const lookup = activityTraceLookupForMessage(conversationId, message);
      return lookup?.dispatchReceiptId
        ? [`${lookup.residentPubkey}:${lookup.dispatchReceiptId}`]
        : [];
    }),
  );
  for (const trace of traces) {
    const resident = trace.residentPubkey.toLowerCase();
    const key = `${resident}:${trace.dispatchReceiptId}`;
    if (
      trace.conversationId !== conversationId ||
      (trace.responseSurface ?? "timeline") !== surface ||
      trace.finalMessageId ||
      represented.has(key)
    )
      continue;
    // A legacy observer-only pending row already represents this live resident.
    if (
      trace.status === "working" &&
      projected.some(
        (message) =>
          message.pubkey?.toLowerCase() === resident &&
          message.id.startsWith("pending-reply:"),
      )
    )
      continue;
    const anchor = projected.find(
      (message) => message.id === trace.anchorMessageId,
    );
    const createdAt = Math.floor(trace.startedAt / 1000);
    const controlReceipt = companionControlReceiptText(trace);
    const row: TimelineMessage = {
      id: `activity:${key}`,
      renderKey: `managed:${key}`,
      activityTraceReceiptId: trace.dispatchReceiptId,
      createdAt,
      pubkey: resident,
      author: resolveUserLabel({ pubkey: resident, profiles }),
      isAgent: true,
      residentPersonaId: personaIds?.get(resident) ?? null,
      time: formatTime(createdAt),
      body: controlReceipt ? `Companion settings: ${controlReceipt}` : "",
      depth: surface === "thread" ? (anchor?.depth ?? 0) + 1 : 0,
      parentId:
        surface === "thread"
          ? (trace.anchorMessageId ?? trace.threadRootId)
          : null,
      rootId:
        surface === "thread"
          ? (trace.threadRootId ?? anchor?.rootId ?? anchor?.id)
          : null,
    };
    let index = projected.length;
    while (index > 0 && projected[index - 1].createdAt > createdAt) index -= 1;
    projected.splice(index, 0, row);
    represented.add(key);
  }
  return projected;
}

/** Remove only proven, exact public narration from a provisional reply body.
 * Signed history, redacted/truncated text and non-prefix matches remain intact.
 */
export function provisionalReplyAfterNarration(
  body: string,
  trace: ActivityTrace | null,
  provisional: boolean,
): string {
  if (!provisional || !trace || trace.truncated) return body;
  let remaining = body;
  for (const entry of trace.entries) {
    if (entry.kind !== "narration" || !entry.text) continue;
    if (!remaining.startsWith(entry.text)) break;
    remaining = remaining.slice(entry.text.length);
  }
  return remaining;
}
