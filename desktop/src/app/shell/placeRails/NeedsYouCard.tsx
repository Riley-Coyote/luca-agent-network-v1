import * as React from "react";
import { Hand } from "lucide-react";

import "@/app/shell/shell-activity.css";
import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import {
  type NeedsYouEntry,
  orderNeedsYou,
} from "@/app/shell/placeRails/needsYou";
import {
  type AskCommon,
  failed,
  PermissionAsk,
  QuestionAsk,
  useAskFocusHandoff,
} from "@/app/shell/placeRails/ManagedAsks";
import {
  PlaceAskRow,
  PlaceQuietButton,
} from "@/app/shell/placeRails/PlaceAskRow";
import {
  PlacePage,
  PlaceSectionLabel,
  placeNoteTime,
} from "@/app/shell/placeRails/PlacePage";
import { PlacePageHead } from "@/app/shell/placeRails/PlacePageHead";
import {
  FollowedNeedRow,
  useFollowedNeedItems,
} from "@/app/shell/placeRails/FollowedNeedsList";
import { type NeedsYou, useNeedsYou } from "@/app/shell/placeRails/useNeedsYou";
import { ProposalAsk } from "@/features/capabilities/ui/RuntimeTaskProposalConfirmation";
import { WaitingNote } from "@/features/capabilities/ui/WaitingWords";
import { useChannelsQuery } from "@/features/channels/hooks";
import { useRoomProjects } from "@/features/channels/lib/roomProjects";
import {
  ProjectProposalAsk,
  ProjectProposalSettled,
} from "@/features/projects/ui/ProjectProposalAsk";
import { useSettledProjectRequests } from "@/features/projects/useProjectProposals";
import { useCommunities } from "@/features/communities/useCommunities";
import {
  applyExchangeSnapshot,
  type ExchangeEntry,
} from "@/features/exchange/exchangeStore";
import {
  exchangeSide,
  namesAsList,
  shownAt,
} from "@/features/exchange/sideConversations";
import { useSideConversations } from "@/features/exchange/useSideConversations";
import type { PendingManagedInput } from "@/shared/api/managedInputs";
import { resolveExchange } from "@/shared/api/exchanges";
import { useIdentityQuery } from "@/shared/api/hooks";
import type { ProjectProposalV1 } from "@/shared/api/tauriProjectProposals";
import type { RuntimeTaskProposal } from "@/shared/api/tauriRuntimeTasks";
import type { PendingManagedPermission } from "@/shared/api/types";
import { EXCHANGE_BUCKET_CEILING } from "@/shared/constants/kinds";
import { normalizePubkey } from "@/shared/lib/pubkey";
import { AgentMark } from "@/shared/ui/AgentMark";

/**
 * Needs you (NAVIGATION.md, "Activity"; SHELL_BUILD.md WP-14, Decided 3 and
 * review fix 6): everything waiting on you, newest first, one flat row each
 * (PlaceAskRow): the ask in its own words, who asks and where, its answers
 * as quiet buttons in the row, and the long form only when asked for. The
 * row opens its conversation. The same list Ghost shows on the phone.
 */

/** One thing waiting on you: its kind, who asks, where and since when. */
export type NeedsYouListItem =
  | (NeedsYouEntry<PendingManagedPermission> & { kind: "permission" })
  | (NeedsYouEntry<PendingManagedInput> & { kind: "question" })
  | (NeedsYouEntry<RuntimeTaskProposal> & { kind: "proposal" })
  | (NeedsYouEntry<ProjectProposalV1> & { kind: "project" })
  | (NeedsYouEntry<ExchangeEntry> & { kind: "exchange" });
type Item = NeedsYouListItem;

function ms(iso: string) {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : null;
}

/**
 * Everything waiting on you, newest first: the one list Needs you and Home
 * both draw (WP-66), with who asks (`nameOf`), where (`roomOf`) and the
 * sources of the project a proposal's room belongs to.
 */
export function useNeedsYouItems() {
  return useNeedsYouItemsOf(useNeedsYou());
}

/** `useNeedsYouItems`, from lists already gathered: Home gathers them with
 *  where each stands (WP-68). */
export function useNeedsYouItemsOf(needs: NeedsYou) {
  const side = useSideConversations();

  // A proposal is answered as in its room: its project's sources name the
  // working folder.
  const channels = useChannelsQuery().data;
  const { activeCommunity } = useCommunities();
  const owner = useIdentityQuery().data?.pubkey;
  const projects = useRoomProjects(
    channels ?? [],
    owner,
    activeCommunity?.relayUrl,
  );
  const sourceIdsOf = React.useCallback(
    (conversationId: string) => projects.get(conversationId)?.sourceIds ?? [],
    [projects],
  );

  const items = React.useMemo(() => {
    const entries: Item[] = [
      ...needs.permissions.map(
        (pending): Item => ({
          askedBy: normalizePubkey(pending.request.residentPubkey),
          at: null,
          conversationId: pending.request.conversationId,
          key: `permission:${pending.pendingId}`,
          kind: "permission",
          value: pending,
        }),
      ),
      ...needs.questions.map(
        (pending): Item => ({
          askedBy: normalizePubkey(pending.request.residentPubkey),
          at: null,
          conversationId: pending.request.conversationId,
          key: `question:${pending.pendingId}`,
          kind: "question",
          value: pending,
        }),
      ),
      ...needs.proposals.map(
        (proposal): Item => ({
          askedBy: normalizePubkey(proposal.residentPubkey),
          at: ms(proposal.createdAt),
          conversationId: proposal.conversationId,
          key: `proposal:${proposal.proposalId}`,
          kind: "proposal",
          value: proposal,
        }),
      ),
      ...needs.projects.map(
        (proposal): Item => ({
          askedBy: normalizePubkey(proposal.residentPubkey),
          at: ms(proposal.createdAt),
          conversationId: proposal.conversationId,
          key: `project:${proposal.requestId}`,
          kind: "project",
          value: proposal,
        }),
      ),
      ...needs.paused.map((entry): Item => {
        // When it paused: its latest turn, as the side conversations know it.
        const known =
          side.items.find(
            (item) =>
              item.kind === "exchange" && item.id === entry.record.exchangeId,
          ) ?? exchangeSide(entry, undefined);
        return {
          askedBy: entry.record.openedBy.toLowerCase(),
          at: shownAt(known),
          conversationId: entry.record.conversationId,
          key: `exchange:${entry.record.exchangeId}`,
          kind: "exchange",
          value: entry,
        };
      }),
    ];
    return orderNeedsYou(entries);
  }, [needs, side.items]);

  // An item opens its conversation; an exchange, at its first message.
  const { goChannel } = useAppNavigation();
  const openItem = React.useCallback(
    (item: Item) =>
      void goChannel(
        item.conversationId,
        item.kind === "exchange"
          ? { messageId: item.value.record.rootEventId }
          : undefined,
      ),
    [goChannel],
  );
  return {
    items,
    nameOf: side.nameOf,
    openItem,
    roomOf: side.roomOf,
    sourceIdsOf,
  };
}

export function NeedsYouCard() {
  const needs = useNeedsYou();
  const { items, nameOf, openItem, roomOf, sourceIdsOf } =
    useNeedsYouItemsOf(needs);
  // Sessions in other apps that wait on you, after Polyphonic's own (WP-80).
  const followed = useFollowedNeedItems(needs.followed);
  const total = items.length + followed.length;

  // An answered item leaves while it holds focus: focus moves on to the
  // next item's first control, or after the last to the empty line.
  const emptyRef = React.useRef<HTMLParagraphElement>(null);
  const keys = React.useMemo(() => items.map((item) => item.key), [items]);
  const { listRef, onFocus } = useAskFocusHandoff(keys, emptyRef);

  // A project answered here leaves its line here, until it is closed or the
  // owner leaves the page; it no longer waits, so it is never counted.
  const [answeredHere, setAnsweredHere] = React.useState<readonly string[]>([]);
  const onAnswered = React.useCallback(
    (requestId: string) =>
      setAnsweredHere((current) => [...current, requestId]),
    [],
  );
  const settled = useSettledProjectRequests(answeredHere);

  // The head's one line (WP-33, Decided 1): how many wait, and from whom,
  // in the order they ask.
  const askers = [
    ...new Set([
      ...items.map((item) => nameOf(item.askedBy)),
      ...followed.map((item) =>
        item.task.runtimeFamily === "codex" ? "Codex" : "Claude Code",
      ),
    ]),
  ];
  const state =
    total > 0 ? `${total} waiting, from ${namesAsList(askers)}` : undefined;

  return (
    <PlacePage testId="needs-you-card">
      <PlacePageHead
        eyebrow="Activity"
        face={<Hand />}
        state={state}
        title="Needs you"
      />
      {settled.lines.length > 0 ? (
        <div className="luca-project-settled-lines">
          {settled.lines.map((line) => (
            <ProjectProposalSettled
              key={line.requestId}
              line={line}
              onDismiss={() => settled.dismiss(line.requestId)}
              onPage
            />
          ))}
        </div>
      ) : null}
      {total === 0 ? (
        <p
          className="luca-place-page-line"
          data-testid="needs-you-empty"
          ref={emptyRef}
          tabIndex={-1}
        >
          Nothing is waiting on you.
        </p>
      ) : (
        <section aria-label="Waiting on you" className="luca-place-group">
          <PlaceSectionLabel count={total} label="Waiting on you" />
          <ul
            className="luca-ask-list luca-place-plate"
            onFocus={onFocus}
            ref={listRef}
          >
            {items.map((item) => (
              <NeedsYouItem
                item={item}
                key={item.key}
                nameOf={nameOf}
                onAnswered={onAnswered}
                onOpen={() => openItem(item)}
                projectSourceIds={sourceIdsOf(item.conversationId)}
                roomOf={roomOf}
              />
            ))}
            {followed.map((item) => (
              <FollowedNeedRow
                item={item}
                key={item.task.taskId}
                nameOf={nameOf}
              />
            ))}
          </ul>
        </section>
      )}
    </PlacePage>
  );
}

/** An item's note: how long a question or approval has waited (WP-82),
 *  else when the item began waiting. */
function itemNote(item: Item): React.ReactNode {
  if (item.kind === "permission" || item.kind === "question")
    return <WaitingNote askedAtMs={item.value.askedAtMs} />;
  return item.at ? placeNoteTime(new Date(item.at).toISOString()) : "now";
}

function NeedsYouItem({
  item,
  nameOf,
  onAnswered,
  onOpen,
  projectSourceIds,
  roomOf,
}: {
  item: Item;
  nameOf: (pubkey: string) => string;
  /** A project ask answered here, to keep its line on the page. */
  onAnswered: (requestId: string) => void;
  onOpen: () => void;
  projectSourceIds: string[];
  roomOf: (conversationId: string) => string;
}) {
  const room = roomOf(item.conversationId);
  const asking =
    item.kind === "exchange"
      ? "Waiting for you"
      : `${nameOf(item.askedBy)} asks`;
  const common: AskCommon = {
    "data-ask-key": item.key,
    "data-needs-key": item.key,
    "data-needs-kind": item.kind,
    "data-testid": `needs-you-${item.key}`,
    face: <AgentMark />,
    note: itemNote(item),
    onOpen,
    openTestId: "needs-you-open",
  };
  return (
    <NeedsYouAsk
      common={common}
      item={item}
      nameOf={nameOf}
      onAnswered={onAnswered}
      projectSourceIds={projectSourceIds}
      summary={room ? `${asking} · ${room}` : asking}
    />
  );
}

/**
 * The ask that answers an item, by its kind: the same answers, in the same
 * words, making the same calls wherever an item is drawn (Needs you, Home).
 * The row's second line, `summary`, is the caller's to say.
 */
export function NeedsYouAsk({
  common,
  item,
  nameOf,
  onAnswered,
  projectSourceIds,
  summary,
}: {
  common: AskCommon;
  item: NeedsYouListItem;
  nameOf: (pubkey: string) => string;
  /** A project ask answered here, to keep its line where it was answered. */
  onAnswered?: (requestId: string) => void;
  projectSourceIds: string[];
  summary: string;
}) {
  if (item.kind === "permission")
    return (
      <PermissionAsk common={common} pending={item.value} summary={summary} />
    );
  if (item.kind === "question")
    return (
      <QuestionAsk common={common} pending={item.value} summary={summary} />
    );
  if (item.kind === "proposal")
    return (
      <ProposalAsk
        common={common}
        projectSourceIds={projectSourceIds}
        proposal={item.value}
        summary={summary}
        who={nameOf(item.askedBy)}
      />
    );
  if (item.kind === "project")
    return (
      <ProjectProposalAsk
        common={common}
        nameOf={nameOf}
        onAnswered={onAnswered}
        proposal={item.value}
        summary={summary}
      />
    );
  const names = namesAsList(item.value.record.members.map(nameOf));
  return (
    <PausedExchangeAsk
      common={common}
      entry={item.value}
      names={names}
      summary={summary}
    />
  );
}

/** A paused exchange's two decisions, as its room's strip offers them. */
function PausedExchangeAsk({
  common,
  entry,
  names,
  summary,
}: {
  common: AskCommon;
  entry: ExchangeEntry;
  names: string;
  summary: string;
}) {
  const [resolving, setResolving] = React.useState<"stop" | "go" | null>(null);
  const atCeiling = entry.record.bucket >= EXCHANGE_BUCKET_CEILING;
  async function decide(action: "stop" | "go") {
    setResolving(action);
    try {
      const snapshot = await resolveExchange(entry.record.exchangeId, action);
      // The head the relay kept, not the one this desktop hoped for.
      if (snapshot) applyExchangeSnapshot(snapshot);
    } catch (error) {
      failed(error, "That exchange could not be resolved.");
    } finally {
      setResolving(null);
    }
  }
  const title = atCeiling
    ? `${names} reached the conversation's limit`
    : `${names} used the ${entry.record.bucket} turns you gave them`;
  return (
    <PlaceAskRow
      {...common}
      answers={
        <>
          <PlaceQuietButton
            data-testid="needs-you-exchange-stop"
            disabled={resolving !== null}
            onClick={() => void decide("stop")}
          >
            Stop here
          </PlaceQuietButton>
          <PlaceQuietButton
            data-testid="needs-you-exchange-go"
            disabled={resolving !== null || atCeiling}
            onClick={() => void decide("go")}
            title={atCeiling ? "Conversation limit reached" : undefined}
          >
            Let them go on
          </PlaceQuietButton>
        </>
      }
      openLabel={`${title}, ${summary}. Open the conversation`}
      summary={summary}
      title={title}
    />
  );
}
