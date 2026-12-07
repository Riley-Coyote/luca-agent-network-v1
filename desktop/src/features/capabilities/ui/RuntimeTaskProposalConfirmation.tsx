import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import {
  PlaceAskLink,
  PlaceAskRow,
  PlaceQuietButton,
} from "@/app/shell/placeRails/PlaceAskRow";
import { runtimeLabel } from "@/features/exchange/sideConversations";
import { ShellFrameDrawn } from "@/shared/features/shellFrameDrawn";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { listRuntimeConnectionStatus } from "@/shared/api/tauriMcp";
import {
  resolveRuntimeTaskProjectFolder,
  respondRuntimeTaskProposal,
  type RuntimeTaskProposal,
} from "@/shared/api/tauriRuntimeTasks";
import { sessionShownName } from "../lib/runtimeTaskHandoff";
import { InRoomStack } from "@/features/channels/ui/roomStackNeedsSlot";
import {
  hasExactRuntimeTaskTarget,
  isExistingRuntimeTask,
  putsWordsIntoSession,
} from "../lib/runtimeTaskPresentation";
import { useRuntimeTasks } from "../useRuntimeTasks";
import {
  RuntimeTaskConfirmationCard,
  type RuntimeTaskConfirmationDetails,
  type RuntimeTaskDraft,
  type RuntimeTaskFacedChoice,
} from "./RuntimeTaskConfirmationCard";
import { SentMessageQuote } from "./SentMessagePreview";

/**
 * The task a proposal asks for, with the details its card opens on: the
 * project's folder, or the folder this conversation's last task ran in, or
 * the existing session's own. Shared by the card and by Activity's Needs you
 * (WP-14), whose row runs it with these defaults.
 */
export function useProposalDraft(
  proposal: RuntimeTaskProposal | undefined,
  projectSourceIds: string[],
  residentNames: ReadonlyMap<string, string>,
): RuntimeTaskDraft | null {
  const existingSession = isExistingRuntimeTask(proposal?.operation);
  const hasProjectSources = projectSourceIds.length > 0;
  const projectFolderQuery = useQuery({
    queryKey: ["runtime-task-project-folder", projectSourceIds],
    queryFn: () => resolveRuntimeTaskProjectFolder(projectSourceIds),
    enabled: Boolean(proposal) && hasProjectSources && !existingSession,
    retry: false,
    staleTime: 10_000,
  });
  // A plain DM carries no project, so nothing resolves a working folder and
  // Run would sit disabled with no way to see why. Fall back to the folder
  // the last task in this conversation ran in — the picker still overrides
  // it, and when there is no prior task the field stays empty.
  const priorTasksQuery = useRuntimeTasks(
    !existingSession && !hasProjectSources
      ? (proposal?.conversationId ?? null)
      : null,
  );
  if (!proposal) return null;
  const lastUsedFolder =
    (priorTasksQuery.data ?? [])
      .slice()
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .find((task) => Boolean(task.workingFolder))?.workingFolder ?? null;
  return {
    canRememberPrivateAsk: proposal.canRememberPrivateAsk === true,
    options: proposal.options,
    conversationId: proposal.conversationId,
    residentPubkey: proposal.residentPubkey,
    residentName: residentNames.get(proposal.residentPubkey) ?? "Your resident",
    runtimeFamily: proposal.runtimeFamily,
    summary: proposal.summary,
    prompt: proposal.summary,
    message: proposal.message,
    workingFolder:
      existingSession || proposal.options?.purpose === "ask"
        ? proposal.targetWorkingFolder
        : (projectFolderQuery.data ?? lastUsedFolder),
    operation: proposal.operation,
    sourceId: proposal.sourceId,
    sessionId: proposal.sessionId,
    targetLabel: proposal.targetLabel,
    targetWorkingFolder: proposal.targetWorkingFolder,
  };
}

/** Every pending proposal in a conversation, in order. Under the frame, the one
 *  drawing every ask has (SHELL_BUILD.md WP-16, Decided 2; WP-80b): Needs you's
 *  row, Not now · Run with its defaults, Details opening them under it, one
 *  item (`li`) per proposal inside the room's one list of asks (WP-23,
 *  ChannelPane.tsx). Without the frame, the cards themselves stacked in order,
 *  each with its own `mb-2` spacing, X and buttons: the only answer there. */
export function RuntimeTaskProposalConfirmation({
  proposals,
  projectSourceIds,
  residentNames,
}: {
  proposals: RuntimeTaskProposal[];
  projectSourceIds: string[];
  residentNames: ReadonlyMap<string, string>;
}) {
  const shellFrame = useShellFrameEnabled();
  if (proposals.length === 0) return null;
  if (shellFrame) {
    return (
      <>
        {proposals.map((proposal) => {
          const who =
            residentNames.get(proposal.residentPubkey) ?? "Your resident";
          return (
            <ProposalAsk
              common={{
                "data-proposal-id": proposal.proposalId,
                "data-testid": "runtime-task-proposal-row",
              }}
              key={proposal.proposalId}
              projectSourceIds={projectSourceIds}
              proposal={proposal}
              summary={`${who} asks`}
              who={who}
            />
          );
        })}
      </>
    );
  }
  return (
    <>
      {proposals.map((proposal) => (
        <RuntimeTaskProposalForm
          key={proposal.proposalId}
          projectSourceIds={projectSourceIds}
          proposal={proposal}
          residentNames={residentNames}
        />
      ))}
    </>
  );
}

/** The card itself: every detail of the task, confirmed as it stands. */
function RuntimeTaskProposalForm({
  proposal,
  projectSourceIds,
  residentNames,
}: {
  proposal: RuntimeTaskProposal;
  projectSourceIds: string[];
  residentNames: ReadonlyMap<string, string>;
}) {
  const draft = useProposalDraft(proposal, projectSourceIds, residentNames);
  if (!draft) return null;

  return (
    <RuntimeTaskConfirmationCard
      draft={draft}
      onCancel={() => {
        void respondRuntimeTaskProposal({
          proposalId: proposal.proposalId,
          approved: false,
        });
      }}
      onConfirm={(details) =>
        respondRuntimeTaskProposal({
          proposalId: proposal.proposalId,
          approved: true,
          runtimeFamily: details.runtimeFamily,
          workingFolder: details.workingFolder,
          permissionMode: details.permissionMode,
          useClaudeApi: details.useClaudeApi,
          rememberAccess: details.rememberAccess,
        })
      }
      onConfirmed={() => {}}
    />
  );
}

/** What a proposal's row carries besides its ask (ManagedAsks.tsx,
 *  `AskCommon`): the attributes its list finds it by, and in a list its time
 *  and its open. */
type ProposalCommon = {
  "data-testid": string;
  /** Who asks, on a page\'s plate (WP-33, Decided 6). */
  face?: React.ReactNode;
  note?: React.ReactNode;
  onOpen?: () => void;
  openTestId?: string;
} & { [attribute: `data-${string}`]: string };

/**
 * What the face's Run or Send carries. Plain Run stays a one-shot native
 * approval, even when API review is offered; once the details' pickers have
 * said something (`chosen`, WP-80b Decided 3), Run carries exactly that. An
 * existing session's target is fixed: no choice can move it.
 */
export function runtimeTaskProposalDefaultResponse(
  proposal: RuntimeTaskProposal,
  folder: string | null,
  approved: boolean,
  chosen: RuntimeTaskConfirmationDetails | null = null,
): Parameters<typeof respondRuntimeTaskProposal>[0] {
  if (!approved) return { approved: false, proposalId: proposal.proposalId };
  const existing = isExistingRuntimeTask(proposal.operation);
  if (
    existing &&
    (!hasExactRuntimeTaskTarget(proposal) ||
      folder !== proposal.targetWorkingFolder)
  ) {
    throw new Error(
      "The exact native session is unavailable. Nothing was sent.",
    );
  }
  if (chosen && !existing) {
    if (!chosen.workingFolder.trim())
      throw new Error("A working folder is needed. Nothing was started.");
    return {
      approved: true,
      permissionMode: chosen.permissionMode,
      proposalId: proposal.proposalId,
      runtimeFamily: chosen.runtimeFamily,
      workingFolder: chosen.workingFolder,
      ...(chosen.useClaudeApi
        ? {
            useClaudeApi: true,
            rememberAccess: chosen.rememberAccess === true,
          }
        : {}),
    };
  }
  if (!folder?.trim())
    throw new Error("A working folder is needed. Nothing was started.");
  return {
    approved: true,
    permissionMode: "normal",
    proposalId: proposal.proposalId,
    runtimeFamily: proposal.runtimeFamily,
    workingFolder: folder,
  };
}

/** Luca's proposal to run Codex or Claude Code, as one ask row: its answers,
 *  its details in one faint line, and Details opening them under the row,
 *  with no answer of their own (WP-80b). A send shows on its face what it
 *  sends and where: the message as a quote, "{who} asks to send this to
 *  {session}", and Send · Not now. The same face in the conversation's
 *  stack, Needs you and a mind's Notebook. */
export function ProposalAsk({
  common,
  projectSourceIds,
  proposal,
  summary,
  who,
}: {
  common: ProposalCommon;
  projectSourceIds: string[];
  proposal: RuntimeTaskProposal;
  summary: string;
  who: string;
}) {
  const residentNames = React.useMemo(
    () => new Map([[proposal.residentPubkey, who]]),
    [proposal.residentPubkey, who],
  );
  const draft = useProposalDraft(proposal, projectSourceIds, residentNames);
  const targets = useQuery({
    queryKey: ["runtime-task-targets"],
    queryFn: listRuntimeConnectionStatus,
    retry: false,
    staleTime: 10_000,
  });
  const [busy, setBusy] = React.useState(false);
  const [change, setChange] = React.useState(false);
  // What the details' pickers say, once they have said anything: the face's
  // Run carries it, and the faint line says it.
  const [choice, setChoice] = React.useState<RuntimeTaskFacedChoice | null>(
    null,
  );
  const existing = isExistingRuntimeTask(proposal.operation);
  const send = proposal.operation === "send_message";
  const continued = proposal.operation === "continue_session";
  // A send or a continue puts words into a session the person has: its face
  // names that session and shows the words (WP-80b, WP-89). A continue from
  // an older host carries no text: its line still names the session, with
  // no quote and nothing made up in its place.
  const intoSession = putsWordsIntoSession(proposal.operation);
  const showsText = send || (continued && proposal.message != null);
  const chosen = existing ? null : choice;
  const inStack = React.useContext(InRoomStack);
  const shellFrame = React.useContext(ShellFrameDrawn);
  const folder = existing
    ? (proposal.targetWorkingFolder ?? null)
    : (draft?.workingFolder ?? null);
  const ready =
    existing ||
    (targets.data ?? []).some(
      (runtime) =>
        runtime.runtimeId === proposal.runtimeFamily &&
        runtime.readiness === "ready" &&
        runtime.authentication === "ready",
    );
  const canRun = existing
    ? hasExactRuntimeTaskTarget(proposal)
    : chosen
      ? chosen.ready
      : Boolean(folder?.trim()) && ready;
  const respond = async (approved: boolean) => {
    if (approved && !canRun) return;
    setBusy(true);
    try {
      await respondRuntimeTaskProposal(
        runtimeTaskProposalDefaultResponse(
          proposal,
          folder,
          approved,
          chosen?.details ?? null,
        ),
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "This runtime task proposal is no longer open.",
      );
      setBusy(false);
    }
  };
  const defaults = runtimeTaskProposalDefaultsLine(
    proposal,
    folder,
    chosen?.details ?? null,
  );
  // A send or a continue names where it goes in the line under its title,
  // the session's name set apart in quotes (WP-80b): a title is a label
  // anyone can write, so it never reads on as part of the sentence.
  const asks = `${who} asks`;
  const target = sessionShownName(
    proposal.targetLabel,
    proposal.targetWorkingFolder,
  );
  const lead = send
    ? `${who} asks to send this to `
    : `${who} asks to continue `;
  const after = continued && showsText ? " with this" : "";
  // Where the line is who asks (and where), the send's line takes its
  // place and keeps the rest; Home's bare name is said by it already.
  const rest = summary.startsWith(asks)
    ? summary.slice(asks.length)
    : summary && summary !== who
      ? ` · ${summary}`
      : "";
  const said = !intoSession
    ? summary
    : target
      ? `${lead}“${target}”${after}${rest}`
      : `${lead}${runtimeLabel(proposal.runtimeFamily)}${after}${rest}`;
  const detailsLine = (
    <>
      <span className="luca-ask-defaults" data-testid="needs-you-defaults">
        {defaults}
      </span>
      <PlaceAskLink
        aria-expanded={change}
        data-testid="needs-you-proposal-change"
        onClick={() => setChange((open) => !open)}
      >
        {change ? "Hide details" : "Details"}
      </PlaceAskLink>
    </>
  );
  const main = (
    <PlaceQuietButton
      data-ask-main={inStack ? "" : undefined}
      data-testid="needs-you-proposal-run"
      disabled={busy || !canRun}
      onClick={() => void respond(true)}
      title={canRun ? undefined : "Choose its details under Details"}
    >
      {send ? "Send" : continued ? "Continue" : "Run"}
    </PlaceQuietButton>
  );
  const notNow = (
    <PlaceQuietButton
      data-testid="needs-you-proposal-not-now"
      disabled={busy}
      onClick={() => void respond(false)}
    >
      Not now
    </PlaceQuietButton>
  );
  return (
    <PlaceAskRow
      {...common}
      answers={
        // One order on every page (WP-80b): the declining answer first, the
        // go-ahead last, as the permission's "Deny · Allow once". Keyboard
        // order is the order drawn. How they are drawn is the page's: in a
        // room's stack, on the right of the details line with the go-ahead
        // filled, as the permission there. With the frame off nothing
        // changes: the old order stays.
        shellFrame ? (
          <>
            {notNow}
            {main}
          </>
        ) : (
          <>
            {main}
            {notNow}
          </>
        )
      }
      data-answers-right={inStack ? "" : undefined}
      data-send-face={showsText ? "" : undefined}
      extra={
        showsText ? (
          <div className="luca-send-face">
            <SentMessageQuote
              message={proposal.message}
              summary={proposal.summary}
            />
            <div className="luca-send-face__details">{detailsLine}</div>
          </div>
        ) : (
          detailsLine
        )
      }
      openLabel={`${proposal.summary}, ${said}. Open the conversation`}
      panel={
        change && draft ? (
          <RuntimeTaskConfirmationCard
            draft={draft}
            faced={{ initial: chosen?.details ?? null, onChange: setChoice }}
            key={proposal.proposalId}
            onCancel={() => setChange(false)}
            onConfirm={async () => undefined}
            onConfirmed={() => {}}
          />
        ) : null
      }
      summary={
        intoSession ? (
          <SendTo
            after={after}
            lead={lead}
            rest={rest}
            target={target ?? runtimeLabel(proposal.runtimeFamily)}
            quoted={target !== null}
          />
        ) : (
          summary
        )
      }
      title={proposal.summary}
    />
  );
}

/** A send's or a continue's line: "{who} asks to send this to “{session}”"
 *  or "{who} asks to continue “{session}” with this", the name in full ink
 *  inside its quotes. What gives way when the line runs out, in order: the
 *  name, down to its first eight characters and one ellipsis; then the words
 *  after its closing quote. The words before it and both quotes never: the
 *  opening quote stays with the name's first character, the closing quote
 *  with its last one shown. With no session name, the app's own name,
 *  unquoted. */
function SendTo({
  after,
  lead,
  quoted,
  rest,
  target,
}: {
  after: string;
  lead: string;
  quoted: boolean;
  rest: string;
  target: string;
}) {
  const chars = [...target];
  return (
    <span className="luca-send-to" data-testid="send-face-to">
      <span className="luca-send-to__lead">{lead}</span>
      {quoted ? <span className="luca-send-to__quote">“</span> : null}
      <span
        className="luca-send-to__name"
        data-floor={
          chars.length >= NAME_FLOOR + 4
            ? `${chars.slice(0, NAME_FLOOR).join("")}…`
            : target
        }
        data-name={target}
        data-quoted={quoted ? "" : undefined}
        data-testid="send-face-session"
      >
        <span className="luca-send-to__shown">{target}</span>
      </span>
      {quoted ? <span className="luca-send-to__quote">”</span> : null}
      {after || rest ? (
        <span className="luca-send-to__rest">
          <span>
            {after}
            {rest}
          </span>
        </span>
      ) : null}
    </span>
  );
}

/** The characters of a session's name always shown, however short the
 *  line; a name is cut only when at least four more would go, since fewer
 *  are no wider than the ellipsis that would replace them. */
const NAME_FLOOR = 8;

/** The faint line's words for a proposal: what Run sends, said. A lasting
 *  grant is said too ("Claude API, remembered"): it is sent. */
export function runtimeTaskProposalDefaultsLine(
  proposal: RuntimeTaskProposal,
  folder: string | null,
  chosen: RuntimeTaskConfirmationDetails | null,
) {
  const existing = isExistingRuntimeTask(proposal.operation);
  const shownFolder = chosen && !existing ? chosen.workingFolder : folder;
  return [
    chosen?.useClaudeApi
      ? chosen.rememberAccess
        ? "Claude API, remembered"
        : "Claude API"
      : runtimeLabel(chosen?.runtimeFamily ?? proposal.runtimeFamily),
    proposal.options?.model,
    proposal.options?.effort
      ? `${proposal.options.effort} effort`
      : proposal.options?.purpose === "ask"
        ? "quick answer"
        : null,
    existing
      ? "its own permissions"
      : chosen?.permissionMode === "full_access"
        ? "Full Access"
        : "ask when needed",
    proposal.options?.purpose === "ask"
      ? null
      : shownFolder?.trim()
        ? folderName(shownFolder)
        : "no folder yet",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The folder's own name, as the defaults line says it. */
function folderName(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
