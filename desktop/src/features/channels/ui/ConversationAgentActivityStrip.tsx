import * as React from "react";
import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { WorkPlan } from "@/shared/ui/WorkPlan";
import { ChevronDown, ChevronUp, RotateCcw, Square, X } from "lucide-react";

import type { AgentActivity } from "@/features/agents/lib/activityPhase";
import type { BotActivityAgent } from "@/features/channels/ui/BotActivityBar";
import type { ChannelAgentSessionAgent } from "@/features/channels/ui/useChannelAgentSessions";
import type {
  ManagedConversationActivity,
  ManagedTurnActivityStep,
} from "@/features/messages/managedPresentationTypes";
import { dismissManagedPresentationActivity } from "@/features/messages/managedPresentationActivityStore";
import { getManagedPresentationTurn } from "@/features/messages/managedPresentationStore";
import {
  managedActivityRunSummary,
  managedActivityStepDetail,
  managedActivityStepIsMono,
  managedActivityStepLabel,
  managedElapsedReadout,
  managedOperationalCopy,
} from "@/features/messages/lib/managedOperationalStatus";
import { activityTraceRanOut } from "@/features/messages/activity/activityTraceProjection";
import { useConversationActivityTraces } from "@/features/messages/activity/useActivityTrace";
import { cn } from "@/shared/lib/cn";
import { normalizePubkey } from "@/shared/lib/pubkey";
import {
  retryRuntimeTask,
  type RuntimeTaskProjection,
} from "@/shared/api/tauriRuntimeTasks";
import {
  runtimeTaskAction,
  runtimeTaskVisible,
} from "@/features/capabilities/lib/runtimeTaskPresentation";
import { runtimeTasksKey } from "@/features/capabilities/useRuntimeTasks";
import {
  RuntimeTaskHandoffAnnouncer,
  RuntimeTaskHandoffLine,
  useHandoffAccessibleNames,
  useRuntimeTaskHandoffRows,
} from "@/features/capabilities/ui/RuntimeTaskHandoffRows";
import { useStopRuntimeTask } from "@/features/capabilities/useStopRuntimeTask";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { HarnessLogo } from "@/shared/ui/HarnessLogo";
import { focusWaitingCard } from "@/features/capabilities/focusWaitingCard";
import { useOpenCards } from "@/features/capabilities/waitingOnYouStore";
import { useChannelsQuery } from "@/features/channels/hooks";
import { isGenericDmChannelName } from "@/features/sidebar/lib/railHomes";
import {
  cardFor,
  type OpenCard,
  waitingElsewhere,
  waitingLine,
} from "@/shared/lib/waitingOnYou";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui/popover";
import {
  EMPTY_ACTIVITY_SHELF_SLOTS,
  type ActivityAnnouncementItem,
  type ActivityShelfRetryTarget,
  type ConversationActivityState,
  activityAnnouncementDelta,
  activityLongWaitLabel,
  activityShelfRetryTarget,
  activityShelfOverflow,
  activityWaitTier,
  conversationActivityLabel,
  currentActivityStep,
  fallbackConversationActivityState,
  isTerminalConversationActivity,
  nextActivityWaitChangeMs,
  reconcileActivityShelfSlots,
} from "./conversationAgentActivityShelf";
import { useResidentStopControl } from "./useResidentStopControl";
import "./conversationAgentActivityShelf.css";

export type ConversationAgentActivityStripProps = {
  agents: BotActivityAgent[];
  channelId: string | null;
  onOpenResident: (pubkey: string) => void;
  sessionAgents: ChannelAgentSessionAgent[];
  workingPubkeys: string[];
  /** Observer-derived phase for residents whose native turn is still live. */
  activityByPubkey?: ReadonlyMap<string, AgentActivity | null>;
  /**
   * Optional presentation lifecycle supplied by the managed stream surface.
   * It takes precedence over observer phases so `finalizing`, terminal, and
   * reconciliation states can share this shelf without another polling loop.
   */
  presentationStateByPubkey?: ReadonlyMap<string, ConversationActivityState>;
  /** Body-free presentation identities used to resolve an exact cancellation
   * receipt only after the owner presses Stop. */
  presentationActivityByPubkey?: ManagedConversationActivity;
  /** Retry remains an explicit owner action; the shelf never retries itself. */
  onRetryResident?: (target: ActivityShelfRetryTarget) => void;
  /** Human typing can occupy the same reserved shelf when no resident works. */
  idleContent?: React.ReactNode;
  /** Permission authority remains native; this slot only places its existing
   * cards inside the one visible current-work surface. */
  permissionContent?: React.ReactNode;
  permissionLabel?: string;
  /** Explicit provider-root tasks are projected here; this surface never
   * becomes their execution or persistence authority. */
  runtimeTasks?: RuntimeTaskProjection[];
  /** Terminal history lives in one acknowledged notice, not this work shelf. */
  quietRuntimeTasks?: boolean;
  /** Public rooms retain the existing private-work redaction. */
  privateConversation?: boolean;
};

/** Shared so an un-narrated item keeps one identity between renders. */
const EMPTY_STEPS: readonly ManagedTurnActivityStep[] = [];

type ActivityShelfItem = {
  key: string;
  name: string;
  pubkey: string;
  retryTarget: ActivityShelfRetryTarget | null;
  state: ConversationActivityState;
  canStop: boolean;
  detail: string | null;
  /** Set only when the owner may close this line themselves. */
  dismissUiKey: string | null;
  /** Null when this line came from an observer phase with no managed turn
   *  behind it: there is no honest clock to start, so none is shown. */
  startedAt: number | null;
  steps: readonly ManagedTurnActivityStep[];
};

/** The conversation the strip is drawn in, for the lines that say a
 *  resident waits on you (WP-82). */
const ActivityConversation = React.createContext<string | null>(null);

/** What a live resident's line says about a card it waits on you for: in
 *  this conversation, or elsewhere. */
function useWaitingOnYou(pubkey: string, live: boolean) {
  const conversationId = React.useContext(ActivityConversation);
  const cards = useOpenCards();
  return live
    ? cardFor(cards, pubkey, conversationId)
    : { elsewhere: null, here: null };
}

/**
 * A resident working here while its open card waits in another conversation:
 * one quiet pointer that opens that conversation, card in view (WP-82, R5).
 * A resident holds one card at a time, so this is how a card elsewhere
 * stays findable from here.
 */
function WaitingElsewhere({ card }: { card: OpenCard }) {
  const { goChannel } = useAppNavigation();
  const channel = useChannelsQuery().data?.find(
    (each) => each.id === card.conversationId,
  );
  const name =
    channel && !isGenericDmChannelName(channel.name)
      ? channel.name.trim()
      : "another conversation";
  return (
    <button
      className="luca-activity-item__action"
      data-testid="resident-activity-waiting-elsewhere"
      onClick={() => {
        void Promise.resolve(goChannel(card.conversationId)).then(() =>
          focusWaitingCard(card.pendingId),
        );
      }}
      type="button"
    >
      <span>{waitingElsewhere(card.kind, name)}</span>
    </button>
  );
}

/** The work tray's word for a resident: what it waits on you for, else its
 *  phase. */
function ActivityStateWord({ item }: { item: ActivityShelfItem }) {
  const waiting = useWaitingOnYou(item.pubkey, isLiveState(item.state));
  return (
    <span>
      {waiting.here
        ? waitingLine(waiting.here.kind)
        : conversationActivityLabel(item.state)}
    </span>
  );
}

/** A resident is still working; nothing has settled and nothing has failed. */
function isLiveState(state: ConversationActivityState) {
  return (
    state === "waking" ||
    state === "thinking" ||
    state === "working" ||
    state === "writing" ||
    state === "finalizing" ||
    state === "stopping"
  );
}

/**
 * Outcomes the owner has to close themselves. A stopped turn is excluded on
 * purpose: the owner pressed Stop, so they already know, and the partial
 * response stays in the timeline either way — that line may fade on its own.
 */
function isDismissableState(state: ConversationActivityState) {
  return (
    state === "settled" ||
    state === "interrupted" ||
    state === "needs-attention"
  );
}

function stateForActivity(activity: AgentActivity | null | undefined) {
  switch (activity?.phase) {
    case "thinking":
      return "thinking" as const;
    case "working":
      return "working" as const;
    case "responding":
      return "writing" as const;
    default:
      return null;
  }
}

function isSessionReady(agent: ChannelAgentSessionAgent | undefined) {
  return !agent || agent.status === "running" || agent.status === "deployed";
}

function isStoppableState(state: ConversationActivityState) {
  return (
    state === "thinking" ||
    state === "working" ||
    state === "writing" ||
    state === "finalizing"
  );
}

/** A seeded turn (sessionEpoch 0, no dispatch receipt) has nothing the
 * runtime can cancel yet — offering Stop in that window always produced
 * the false "could not be stopped" failure. Mirrors the stop control's
 * own cancellability condition. */
function hasCancellableManagedTurn(uiKey: string | undefined): boolean {
  if (!uiKey) {
    return false;
  }
  const turn = getManagedPresentationTurn(uiKey);
  return Boolean(
    turn && turn.sessionEpoch !== 0 && turn.dispatchReceiptId.length > 0,
  );
}

function runtimeTaskLabel(task: RuntimeTaskProjection): string {
  switch (task.state) {
    case "queued":
      return "Starting task";
    case "active":
      return task.currentStep ?? "Working";
    case "stopping":
      return "Stopping task";
    case "failed":
      return task.error ?? "Task needs attention";
    case "interrupted":
      return "Interrupted when Polyphonic closed";
    case "succeeded":
      return "Task complete";
    default:
      return "Task stopped";
  }
}

function runtimeTaskProvider(task: RuntimeTaskProjection): string {
  return task.runtimeFamily === "codex" ? "Codex" : "Claude Code";
}

function RuntimeTaskCompactItem({
  expanded,
  onDismiss,
  onStop,
  onToggle,
  stopping,
  task,
  privateConversation,
}: {
  expanded: boolean;
  onDismiss: () => void;
  onStop: (task: RuntimeTaskProjection) => void;
  onToggle: () => void;
  stopping: boolean;
  task: RuntimeTaskProjection;
  privateConversation: boolean;
}) {
  const action = runtimeTaskAction(task);
  const { goAppTask } = useAppNavigation();
  // The new look only: the classic row has no margin to hang a mark in.
  const shellFrame = useShellFrameEnabled();
  const needsAttention =
    task.state === "failed" || task.state === "interrupted";
  return (
    <div className="luca-runtime-task">
      <div
        className="luca-activity-item luca-runtime-task-item"
        data-activity-state={task.state}
      >
        {/* The app's mark, hung in the margin as a hand-off's row hangs it. */}
        {shellFrame ? (
          <span aria-hidden className="luca-handoff-item__mark">
            <HarnessLogo
              appearance="brand"
              decorative
              harness={task.runtimeFamily === "codex" ? "codex" : "claude"}
              size={14}
            />
          </span>
        ) : null}
        <button
          className="luca-activity-item__resident"
          onClick={onToggle}
          type="button"
        >
          <span className="luca-runtime-task-item__identity">
            <span className="luca-activity-item__name">
              {runtimeTaskProvider(task)}
            </span>
            <span
              className="luca-runtime-task-item__title"
              title={task.summary}
            >
              {task.summary}
            </span>
            <RuntimeTaskElapsed task={task} />
          </span>
          {needsAttention ? (
            <span className="luca-runtime-task-item__summary">
              {task.summary}
            </span>
          ) : null}
          <span className="luca-activity-item__state">
            {task.options?.purpose === "ask" &&
            task.state === "active" &&
            task.currentStep === "Working in Claude Code"
              ? "Waiting for a reply"
              : runtimeTaskLabel(task)}
          </span>
        </button>
        <button
          className="luca-activity-item__action"
          type="button"
          onClick={() =>
            goAppTask(
              task.runtimeFamily === "codex" ? "codex" : "claude",
              task.taskId,
            )
          }
        >
          Open task
        </button>
        {task.completedSteps > 0 && task.options?.purpose !== "ask" ? (
          <button
            aria-expanded={expanded}
            className="luca-activity-item__steps"
            onClick={onToggle}
            type="button"
          >
            <span>{task.completedSteps}</span>
            {expanded ? <ChevronDown aria-hidden /> : <ChevronUp aria-hidden />}
          </button>
        ) : null}
        {action === "stop" ? (
          <button
            className="luca-activity-item__action"
            disabled={stopping}
            onClick={() => onStop(task)}
            type="button"
          >
            <Square aria-hidden className="size-3" />
            Stop
          </button>
        ) : action === "retry" ? (
          <button
            className="luca-activity-item__action"
            onClick={() => void retryRuntimeTask(task.taskId)}
            type="button"
          >
            <RotateCcw aria-hidden className="size-3" />
            Retry
          </button>
        ) : action === "dismiss" ? (
          <button
            className="luca-activity-item__action"
            onClick={onDismiss}
            type="button"
          >
            <X aria-hidden className="size-3" />
            Dismiss
          </button>
        ) : null}
      </div>
      <WorkPlan
        plan={task.plan}
        privateConversation={privateConversation}
        settled={task.state !== "active" && task.state !== "queued"}
      />
    </div>
  );
}

function RuntimeTaskElapsed({ task }: { task: RuntimeTaskProjection }) {
  const live =
    task.state === "queued" ||
    task.state === "active" ||
    task.state === "stopping";
  const [now, setNow] = React.useState(() => Date.now());
  const startedAt = Date.parse(task.startedAt);
  const completedAt = task.completedAt ? Date.parse(task.completedAt) : now;
  const elapsed =
    Number.isFinite(startedAt) && Number.isFinite(completedAt)
      ? Math.max(0, completedAt - startedAt)
      : 0;
  React.useEffect(() => {
    if (!live) return;
    const id = window.setTimeout(
      () => setNow(Date.now()),
      nextActivityWaitChangeMs(elapsed),
    );
    return () => window.clearTimeout(id);
  }, [elapsed, live]);
  const label = managedElapsedReadout(elapsed);
  return label ? (
    <span className="luca-activity-item__elapsed">{label}</span>
  ) : null;
}

/**
 * The shelf's only ticking clock.
 *
 * The clock lives in this leaf rather than in the strip so a passing second
 * repaints one span — the item, the shelf, and the timeline above it all stay
 * still. It runs only while the resident is live; a finished line has nothing
 * left to count.
 *
 * And it wakes only when the line would actually read differently: a chained
 * timeout to the next tier boundary while there is no clock on screen, then
 * once a minute once there is. Short work does not need a clock at all.
 */
function ActivityWait({
  detail,
  label,
  mono,
  startedAt,
}: {
  detail: string | null;
  label: string;
  mono: boolean;
  startedAt: number;
}) {
  const [now, setNow] = React.useState(() => Date.now());
  const elapsed = Math.max(0, now - startedAt);
  // Scheduled from the elapsed value this render actually PAINTED, not from a
  // fresh clock read, so the next wake lands where the line's own arithmetic
  // says it should — and so each tick re-arms the one after it.
  React.useEffect(() => {
    const id = setTimeout(
      () => setNow(Date.now()),
      nextActivityWaitChangeMs(elapsed),
    );
    return () => clearTimeout(id);
  }, [elapsed]);
  const tier = activityWaitTier(elapsed);
  // Under a few seconds the app does not narrate its own latency at all.
  if (tier === "indicator")
    return <span className="luca-activity-item__state" />;
  const elapsedReadout = managedElapsedReadout(elapsed);
  return (
    <span className="luca-activity-item__state">
      <span className="luca-activity-item__label" key={label}>
        {tier === "long" ? activityLongWaitLabel(label) : label}
      </span>
      {detail ? (
        <span
          className="luca-activity-item__detail"
          data-mono={mono ? "true" : "false"}
        >
          {detail}
        </span>
      ) : null}
      {elapsedReadout ? (
        <span className="luca-activity-item__elapsed">{elapsedReadout}</span>
      ) : null}
    </span>
  );
}

/** One narrated step. Lines are placed by their ordinal and never move again;
 *  a repeated ordinal updates in place, so nothing reorders under the eye. */
function ActivityStepLine({
  live,
  step,
}: {
  live: boolean;
  step: ManagedTurnActivityStep;
}) {
  const detail = managedActivityStepDetail(step);
  return (
    <div
      className="luca-activity-step"
      data-live={live && step.status === "active" ? "true" : "false"}
      data-status={step.status}
    >
      {step.kind === "web" ? (
        // A reserved, neutral mark rather than a favicon: fetching one would
        // tell a third party which pages this conversation touched. The box is
        // sized here so a locally-sourced icon could land without any shift.
        <span aria-hidden="true" className="luca-activity-step__favicon" />
      ) : (
        <span aria-hidden="true" className="luca-activity-step__mark" />
      )}
      <span className="luca-activity-step__label">
        {managedActivityStepLabel(step)}
      </span>
      {detail ? (
        <span
          className="luca-activity-step__detail"
          data-mono={managedActivityStepIsMono(step.kind) ? "true" : "false"}
        >
          {detail}
        </span>
      ) : null}
    </div>
  );
}

/** The work history, kept out of the collapsed line but never discarded. */
function ActivitySteps({
  expanded,
  item,
  onToggle,
}: {
  expanded: boolean;
  item: ActivityShelfItem;
  onToggle: () => void;
}) {
  return (
    <button
      aria-expanded={expanded}
      aria-label={`${expanded ? "Collapse" : "Review"} ${item.name}'s ${item.steps.length} ${
        item.steps.length === 1 ? "step" : "steps"
      }`}
      className="luca-activity-item__steps"
      onClick={onToggle}
      type="button"
    >
      {/* WP-STRIP1 · decision 4: a number gets its noun or it goes. This read
          "18 ^", which says nothing and looks like a stepper. The count is
          only drawn here, where the expansion it opens actually lives — the
          thread row carries the narration instead. */}
      <span>
        {item.steps.length} {item.steps.length === 1 ? "step" : "steps"}
      </span>
      {expanded ? <ChevronDown aria-hidden /> : <ChevronUp aria-hidden />}
    </button>
  );
}

/**
 * The settled state of a narrated run, or the plain phase word. Live turns do
 * not resolve their text here — see `ActivityWait`, which decides how much to
 * say based on how long the owner has been waiting.
 */
function settledStateLabel(item: ActivityShelfItem): string {
  if (item.state === "settled") {
    return managedActivityRunSummary(item.steps) ?? "Done";
  }
  if (item.state === "interrupted")
    return conversationActivityLabel(item.state);
  return item.detail ?? conversationActivityLabel(item.state);
}

function ActivityItem({
  compact = false,
  expanded = false,
  item,
  onDismiss,
  onOpenResident,
  onRetryResident,
  onStop,
  onToggleDetails,
  replacement = false,
}: {
  compact?: boolean;
  expanded?: boolean;
  item: ActivityShelfItem;
  onDismiss: (item: ActivityShelfItem) => void;
  onOpenResident: (pubkey: string) => void;
  onRetryResident?: (target: ActivityShelfRetryTarget) => void;
  onStop: (pubkey: string) => void;
  onToggleDetails?: () => void;
  replacement?: boolean;
}) {
  const terminal = isTerminalConversationActivity(item.state);
  const live = isLiveState(item.state);
  const step = currentActivityStep(item.steps);
  const waiting = useWaitingOnYou(item.pubkey, live);
  return (
    <div
      className={cn(
        "luca-activity-item",
        compact && "luca-activity-item--compact",
        replacement && "luca-activity-item--replacement",
      )}
      data-activity-state={item.state}
      data-resident-pubkey={item.key}
      data-testid={`resident-activity-${item.key}`}
    >
      <button
        aria-label={`Open details for ${item.name}`}
        className={cn(
          "luca-activity-item__resident",
          !compact && "luca-activity-item__resident--status-only",
        )}
        onClick={() => onOpenResident(item.pubkey)}
        title={item.name}
        type="button"
      >
        {compact ? (
          <span className="luca-activity-item__name">{item.name}</span>
        ) : null}
        {waiting.here ? (
          // Waiting on you is not working: no clock, no phase, Needs you's
          // words (WP-82).
          <span
            className="luca-activity-item__state"
            data-waiting-on-you={waiting.here.kind}
          >
            <span className="luca-activity-item__label">
              {waitingLine(waiting.here.kind)}
            </span>
          </span>
        ) : live && item.startedAt !== null ? (
          <ActivityWait
            detail={step ? managedActivityStepDetail(step) : null}
            label={
              step
                ? managedActivityStepLabel(step)
                : conversationActivityLabel(item.state)
            }
            mono={step ? managedActivityStepIsMono(step.kind) : false}
            startedAt={item.startedAt}
          />
        ) : (
          <span className="luca-activity-item__state">
            <span className="luca-activity-item__label">
              {settledStateLabel(item)}
            </span>
          </span>
        )}
      </button>
      {waiting.elsewhere ? <WaitingElsewhere card={waiting.elsewhere} /> : null}
      {item.steps.length > 0 && onToggleDetails ? (
        <ActivitySteps
          expanded={expanded}
          item={item}
          onToggle={onToggleDetails}
        />
      ) : null}
      {item.retryTarget && onRetryResident ? (
        <button
          aria-label={`Retry ${item.name}`}
          className="luca-activity-item__action"
          onClick={() => {
            if (item.retryTarget) onRetryResident(item.retryTarget);
          }}
          type="button"
        >
          <RotateCcw aria-hidden="true" className="h-3 w-3" />
          <span>Retry</span>
        </button>
      ) : !terminal && item.state !== "settled" ? (
        <button
          aria-label={`Stop ${item.name}`}
          className="luca-activity-item__action"
          disabled={!item.canStop || item.state === "stopping"}
          onClick={() => onStop(item.pubkey)}
          type="button"
        >
          <Square aria-hidden="true" className="h-3 w-3" />
          <span>{item.state === "stopping" ? "Stopping" : "Stop"}</span>
        </button>
      ) : null}
      {item.dismissUiKey ? (
        <button
          aria-label={`Dismiss ${item.name}`}
          className="luca-activity-item__dismiss"
          data-testid={`resident-activity-dismiss-${item.key}`}
          onClick={() => onDismiss(item)}
          type="button"
        >
          <X aria-hidden="true" className="h-3 w-3" />
        </button>
      ) : null}
    </div>
  );
}

function ActivityDisclosure({
  items,
  label,
  onDismiss,
  onOpenResident,
  onRetryResident,
  onStop,
  onStopAll,
}: {
  items: ActivityShelfItem[];
  label: string;
  onDismiss: (item: ActivityShelfItem) => void;
  onOpenResident: (pubkey: string) => void;
  onRetryResident?: (target: ActivityShelfRetryTarget) => void;
  onStop: (pubkey: string) => void;
  onStopAll: () => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          aria-label={`${label}. View all resident activity.`}
          className="luca-activity-disclosure"
          type="button"
        >
          <span>{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="All resident activity"
        className="luca-activity-popover w-80 p-2"
        side="top"
        sideOffset={8}
      >
        <div className="luca-activity-popover__heading">
          <span>Resident activity</span>
          <span>{items.length} active</span>
        </div>
        <div className="luca-activity-popover__list">
          {items.map((item) => (
            <ActivityItem
              compact
              item={item}
              key={item.key}
              onDismiss={onDismiss}
              onOpenResident={onOpenResident}
              onRetryResident={onRetryResident}
              onStop={onStop}
            />
          ))}
        </div>
        {items.filter((item) => item.canStop).length > 1 ? (
          <button
            className="luca-activity-popover__stop-all"
            onClick={onStopAll}
            type="button"
          >
            <Square aria-hidden="true" className="h-3 w-3" />
            Stop all
          </button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function normalizedStateMap(
  states: ReadonlyMap<string, ConversationActivityState> | undefined,
): Map<string, ConversationActivityState> {
  return new Map(
    [...(states?.entries() ?? [])].map(([pubkey, state]) => [
      normalizePubkey(pubkey),
      state,
    ]),
  );
}

/** Where a stopped task's receipt is kept: its conversation's own list. */
const conversationTasks = (task: RuntimeTaskProjection) =>
  runtimeTasksKey(task.conversationId);

/** The strip, told which conversation it is drawn in so a resident's line
 *  can say it waits on you here or point to where it does (WP-82). */
export function ConversationAgentActivityStrip(
  props: ConversationAgentActivityStripProps,
) {
  return (
    <ActivityConversation.Provider value={props.channelId}>
      <ConversationAgentActivityStripBody {...props} />
    </ActivityConversation.Provider>
  );
}

function ConversationAgentActivityStripBody({
  agents,
  channelId,
  onOpenResident,
  sessionAgents,
  workingPubkeys,
  activityByPubkey,
  presentationActivityByPubkey,
  presentationStateByPubkey,
  onRetryResident,
  idleContent,
  permissionContent,
  permissionLabel = "Permission needed",
  runtimeTasks = [],
  quietRuntimeTasks = false,
  privateConversation = false,
}: ConversationAgentActivityStripProps) {
  const { stop: stopRuntimeTask, stopping: stoppingTaskIds } =
    useStopRuntimeTask(conversationTasks);
  const slotState = React.useRef(EMPTY_ACTIVITY_SHELF_SLOTS);
  const announcedChannelId = React.useRef(channelId);
  const announcedItems = React.useRef(
    new Map<string, ActivityAnnouncementItem>(),
  );
  const [liveAnnouncement, setLiveAnnouncement] = React.useState("");
  const permissionActive = Boolean(permissionContent);
  const previousPermissionActive = React.useRef(permissionActive);
  const [expanded, setExpanded] = React.useState(permissionActive);
  const [dismissedRuntimeTasks, setDismissedRuntimeTasks] = React.useState(
    () => new Set<string>(),
  );
  const [runtimeNow, setRuntimeNow] = React.useState(() => Date.now());
  // A message handed to another app's session: its own row here, and its
  // only place in the conversation (quiet shell only; the classic layout
  // keeps its receipt).
  const { dismiss: dismissHandoff, rows: handoffRows } =
    useRuntimeTaskHandoffRows({
      channelId,
      dismissed: dismissedRuntimeTasks,
      enabled: quietRuntimeTasks,
      tasks: runtimeTasks,
    });
  const dismissRuntimeTask = React.useCallback(
    (taskId: string) =>
      setDismissedRuntimeTasks((current) => {
        const next = new Set(current);
        next.add(taskId);
        return next;
      }),
    [],
  );
  const handoffNames = useHandoffAccessibleNames(handoffRows);
  const visibleRuntimeTasks = runtimeTasks.filter(
    (task) =>
      (!quietRuntimeTasks ||
        task.state === "queued" ||
        task.state === "active" ||
        task.state === "stopping") &&
      runtimeTaskVisible(task, dismissedRuntimeTasks, runtimeNow),
  );

  React.useEffect(() => {
    if (quietRuntimeTasks) return;
    const nextExpiry = runtimeTasks
      .filter((task) => task.state === "succeeded" && task.completedAt)
      .map(
        (task) => Date.parse(task.completedAt as string) + 4_000 - Date.now(),
      )
      .filter((remaining) => remaining > 0)
      .sort((left, right) => left - right)[0];
    if (nextExpiry === undefined) return;
    const id = window.setTimeout(
      () => setRuntimeNow(Date.now()),
      nextExpiry + 16,
    );
    return () => window.clearTimeout(id);
  }, [quietRuntimeTasks, runtimeTasks]);

  const sessions = React.useMemo(
    () =>
      new Map(
        sessionAgents.map((agent) => [normalizePubkey(agent.pubkey), agent]),
      ),
    [sessionAgents],
  );
  const knownAgents = React.useMemo(() => {
    const known = new Map<string, BotActivityAgent>();
    for (const agent of sessionAgents) {
      known.set(normalizePubkey(agent.pubkey), agent);
    }
    for (const agent of agents) {
      known.set(normalizePubkey(agent.pubkey), agent);
    }
    return known;
  }, [agents, sessionAgents]);
  const observerActivity = React.useMemo(
    () =>
      new Map(
        [...(activityByPubkey?.entries() ?? [])].map(([pubkey, activity]) => [
          normalizePubkey(pubkey),
          activity,
        ]),
      ),
    [activityByPubkey],
  );
  const presentationStates = React.useMemo(
    () => normalizedStateMap(presentationStateByPubkey),
    [presentationStateByPubkey],
  );
  const presentationActivity = React.useMemo(
    () =>
      new Map(
        [...(presentationActivityByPubkey?.entries() ?? [])].map(
          ([pubkey, activity]) => [normalizePubkey(pubkey), activity],
        ),
      ),
    [presentationActivityByPubkey],
  );
  const { localStates, stopResidents, clearLocalState } =
    useResidentStopControl({ channelId, presentationActivity });
  // The turn's own trail is the one place that knows a card ran out (WP-82).
  const activityTraces = useConversationActivityTraces(channelId);

  const activeKeys = React.useMemo(() => {
    const keys: string[] = [];
    const seen = new Set<string>();
    const add = (pubkey: string) => {
      const key = normalizePubkey(pubkey);
      if (!key || seen.has(key)) return;
      seen.add(key);
      keys.push(key);
    };
    for (const pubkey of workingPubkeys) add(pubkey);
    for (const pubkey of observerActivity.keys()) add(pubkey);
    for (const pubkey of presentationStates.keys()) add(pubkey);
    for (const pubkey of presentationActivity.keys()) add(pubkey);
    for (const pubkey of localStates.keys()) add(pubkey);
    return keys;
  }, [
    localStates,
    observerActivity,
    presentationActivity,
    presentationStates,
    workingPubkeys,
  ]);

  const previousSlotState = slotState.current;
  slotState.current = reconcileActivityShelfSlots(
    previousSlotState,
    activeKeys,
  );

  const itemsByKey = React.useMemo(() => {
    const items = new Map<string, ActivityShelfItem>();
    for (const key of activeKeys) {
      const agent = knownAgents.get(key);
      const local = localStates.get(key);
      const presentation = presentationStates.get(key);
      const observed = stateForActivity(observerActivity.get(key));
      const resolvedState =
        local ??
        presentation ??
        observed ??
        fallbackConversationActivityState(isSessionReady(sessions.get(key)));
      const pubkey = agent?.pubkey ?? key;
      const processActivity = presentationActivity.get(key);
      // A retained work summary reports its turn's phase as "finalizing", and
      // the presentation state is derived from that same phase — so the settled
      // flag is the only thing that tells a finished run from a live one, and
      // it has to outrank both. Reading the phase alone would leave a Stop
      // button under an answer that already arrived. A local stop still wins:
      // that is an owner action in flight, and it is about to be the truth.
      const state =
        processActivity?.settled && !local
          ? ("settled" as const)
          : resolvedState;
      items.set(key, {
        key,
        name: agent?.name ?? "Resident",
        pubkey,
        retryTarget: activityShelfRetryTarget(
          processActivity?.phase,
          pubkey,
          processActivity?.uiKey,
          processActivity?.failure != null,
        ),
        state,
        canStop:
          Boolean(channelId) &&
          Boolean(processActivity?.uiKey) &&
          isStoppableState(state) &&
          hasCancellableManagedTurn(processActivity?.uiKey),
        detail:
          state === "interrupted"
            ? "The previous response ended when Luca restarted. Retry is an owner action."
            : (managedOperationalCopy(
                processActivity?.phase ?? "thinking",
                processActivity?.failure ?? null,
                processActivity?.handoffTargetName ?? null,
                // WP-73: the shelf says only how a turn ended. While a turn
                // is live its row alone says the model can't be reached.
                processActivity?.failure
                  ? (processActivity.modelUnreachable ?? null)
                  : null,
                activityTraces.some(
                  (trace) =>
                    normalizePubkey(trace.residentPubkey) === key &&
                    trace.dispatchReceiptId ===
                      processActivity?.dispatchReceiptId &&
                    activityTraceRanOut(trace),
                ),
              )?.label ?? null),
        dismissUiKey:
          isDismissableState(state) && processActivity?.uiKey
            ? processActivity.uiKey
            : null,
        startedAt: processActivity?.startedAt ?? null,
        steps: processActivity?.steps ?? EMPTY_STEPS,
      });
    }
    return items;
  }, [
    activeKeys,
    activityTraces,
    channelId,
    knownAgents,
    localStates,
    observerActivity,
    presentationActivity,
    presentationStates,
    sessions,
  ]);

  const orderedItems = React.useMemo(
    () =>
      slotState.current.order.flatMap((key) => {
        const item = itemsByKey.get(key);
        return item ? [item] : [];
      }),
    [itemsByKey],
  );
  const visibleSlots = slotState.current.slots.slice(
    0,
    slotState.current.capacity,
  );
  const visibleSlotEntries = [
    {
      id: "first",
      residentKey: visibleSlots[0] ?? null,
      replacement:
        Boolean(previousSlotState.slots[0]) &&
        previousSlotState.slots[0] !== visibleSlots[0],
    },
    {
      id: "second",
      residentKey: visibleSlots[1] ?? null,
      replacement:
        Boolean(previousSlotState.slots[1]) &&
        previousSlotState.slots[1] !== visibleSlots[1],
    },
    {
      id: "third",
      residentKey: visibleSlots[2] ?? null,
      replacement:
        Boolean(previousSlotState.slots[2]) &&
        previousSlotState.slots[2] !== visibleSlots[2],
    },
  ].slice(0, slotState.current.capacity);
  const overflowCount = activityShelfOverflow(slotState.current).length;
  const stoppableItems = orderedItems.filter((item) => item.canStop);
  // A retained work summary is background information. Someone typing right
  // now is not, so the settled row yields the shelf back for the duration.
  const liveItems = orderedItems.filter((item) => item.state !== "settled");
  const showIdleContent =
    liveItems.length === 0 &&
    visibleRuntimeTasks.length === 0 &&
    Boolean(idleContent);
  const hasWorkTrayContent =
    orderedItems.length > 0 ||
    visibleRuntimeTasks.length > 0 ||
    handoffRows.length > 0 ||
    permissionActive;
  // With only hand-offs in the panel there is no line of its own to hold.
  const innerEmpty =
    !permissionContent &&
    !showIdleContent &&
    visibleRuntimeTasks.length === 0 &&
    orderedItems.length === 0;

  // Permission is the one Work Tray state that cannot wait behind disclosure.
  // Open it in the layout phase so the decision controls are present in the
  // first paint, while still letting the owner collapse it afterwards.
  React.useLayoutEffect(() => {
    if (permissionActive && !previousPermissionActive.current) {
      setExpanded(true);
    }
    previousPermissionActive.current = permissionActive;
  }, [permissionActive]);

  React.useEffect(() => {
    if (!hasWorkTrayContent) setExpanded(false);
  }, [hasWorkTrayContent]);

  const handleStopResident = React.useCallback(
    (pubkey: string) => void stopResidents([pubkey]),
    [stopResidents],
  );
  const handleRetryResident = React.useCallback(
    (target: ActivityShelfRetryTarget) => {
      clearLocalState(target.residentPubkey);
      onRetryResident?.(target);
    },
    [clearLocalState, onRetryResident],
  );
  const handleDismissResident = React.useCallback(
    (item: ActivityShelfItem) => {
      if (!item.dismissUiKey) return;
      // Both halves have to go, or the local stop state re-seeds the line the
      // owner just closed.
      clearLocalState(item.pubkey);
      dismissManagedPresentationActivity(
        item.dismissUiKey,
        channelId ?? undefined,
      );
    },
    [channelId, clearLocalState],
  );
  const handleStopAll = React.useCallback(
    () => void stopResidents(stoppableItems.map((item) => item.pubkey)),
    [stopResidents, stoppableItems],
  );
  React.useEffect(() => {
    const current = new Map(
      orderedItems.map((item) => [
        item.key,
        { name: item.name, state: item.state },
      ]),
    );
    const previous =
      announcedChannelId.current === channelId
        ? announcedItems.current
        : new Map<string, ActivityAnnouncementItem>();
    announcedChannelId.current = channelId;
    announcedItems.current = current;
    setLiveAnnouncement(activityAnnouncementDelta(previous, current));
  }, [channelId, orderedItems]);

  return (
    <section
      aria-label="Current work"
      className="luca-activity-shelf luca-work-tray"
      data-active-count={orderedItems.length + visibleRuntimeTasks.length}
      data-expanded={expanded ? "true" : "false"}
      data-state={
        showIdleContent && handoffRows.length === 0
          ? "typing"
          : hasWorkTrayContent
            ? "active"
            : idleContent
              ? "typing"
              : "idle"
      }
      data-testid="conversation-activity-shelf"
    >
      <div
        className="luca-activity-shelf__inner"
        hidden={innerEmpty && handoffRows.length > 0}
      >
        {permissionContent &&
        orderedItems.length === 0 &&
        visibleRuntimeTasks.length === 0 ? (
          <button
            aria-expanded={expanded}
            className="luca-work-tray__permission-trigger"
            onClick={() => setExpanded((value) => !value)}
            type="button"
          >
            <span>{permissionLabel}</span>
            {expanded ? <ChevronDown aria-hidden /> : <ChevronUp aria-hidden />}
          </button>
        ) : null}
        {showIdleContent ? (
          <div className="luca-activity-shelf__idle-content">{idleContent}</div>
        ) : null}
        {visibleRuntimeTasks[0] ? (
          <RuntimeTaskCompactItem
            expanded={expanded}
            onDismiss={() =>
              dismissRuntimeTask(visibleRuntimeTasks[0]?.taskId ?? "")
            }
            onStop={stopRuntimeTask}
            onToggle={() => setExpanded((value) => !value)}
            stopping={stoppingTaskIds.has(visibleRuntimeTasks[0].taskId)}
            task={visibleRuntimeTasks[0]}
            privateConversation={privateConversation}
          />
        ) : null}
        <div
          className="luca-activity-shelf__slots"
          data-testid="conversation-activity-slots"
          style={{
            visibility: showIdleContent ? "hidden" : undefined,
            gridTemplateColumns: `repeat(${Math.max(
              1,
              slotState.current.capacity,
            )}, minmax(0, 1fr))`,
          }}
        >
          {visibleSlotEntries.map((slot, index) => (
            <div
              className="luca-activity-shelf__slot"
              data-activity-slot={index}
              key={slot.id}
            >
              {slot.residentKey && itemsByKey.has(slot.residentKey) ? (
                <ActivityItem
                  expanded={expanded}
                  item={itemsByKey.get(slot.residentKey) as ActivityShelfItem}
                  key={slot.residentKey}
                  onDismiss={handleDismissResident}
                  onOpenResident={onOpenResident}
                  onRetryResident={
                    onRetryResident ? handleRetryResident : undefined
                  }
                  onStop={handleStopResident}
                  onToggleDetails={() => setExpanded((value) => !value)}
                  replacement={slot.replacement}
                />
              ) : null}
            </div>
          ))}
        </div>
        {overflowCount > 0 ? (
          <div className="luca-activity-shelf__overflow">
            <ActivityDisclosure
              items={orderedItems}
              label={`+${overflowCount} working`}
              onDismiss={handleDismissResident}
              onOpenResident={onOpenResident}
              onRetryResident={
                onRetryResident ? handleRetryResident : undefined
              }
              onStop={handleStopResident}
              onStopAll={handleStopAll}
            />
          </div>
        ) : null}
        {stoppableItems.length > 1 ? (
          <button
            aria-label="Stop all active residents in this conversation"
            className="luca-activity-shelf__stop-all"
            onClick={handleStopAll}
            type="button"
          >
            <Square aria-hidden="true" className="h-3 w-3" />
            Stop all
          </button>
        ) : null}
        {orderedItems.length > 1 ? (
          <div className="luca-activity-shelf__compact">
            <ActivityDisclosure
              items={orderedItems}
              label={
                liveItems.length > 0
                  ? `${orderedItems.length} residents working`
                  : `${orderedItems.length} residents`
              }
              onDismiss={handleDismissResident}
              onOpenResident={onOpenResident}
              onRetryResident={
                onRetryResident ? handleRetryResident : undefined
              }
              onStop={handleStopResident}
              onStopAll={handleStopAll}
            />
          </div>
        ) : null}
      </div>
      {handoffRows.map((row) => (
        <RuntimeTaskHandoffLine
          key={row.taskId}
          name={handoffNames.get(row.taskId) ?? row.label}
          onDismiss={dismissHandoff}
          row={row}
        />
      ))}
      {expanded ? (
        <div
          className="luca-work-tray__expanded"
          data-priority={permissionActive ? "permission" : undefined}
          data-testid="conversation-work-tray-expanded"
        >
          <div className="luca-work-tray__heading">
            <span>Current work</span>
            <button
              aria-label="Collapse current work"
              onClick={() => setExpanded(false)}
              type="button"
            >
              <ChevronDown aria-hidden />
            </button>
          </div>
          {permissionContent ? (
            <div className="luca-work-tray__permissions">
              {permissionContent}
            </div>
          ) : null}
          <div className="luca-work-tray__runs">
            {visibleRuntimeTasks.map((task) => (
              <section className="luca-work-tray__run" key={task.taskId}>
                <div className="luca-work-tray__run-heading">
                  <span>{task.summary}</span>
                  <span>{runtimeTaskProvider(task)}</span>
                </div>
                <div className="luca-runtime-task-run__meta">
                  <span>
                    {task.permissionMode === "full_access"
                      ? "Full Access"
                      : "Ask when needed"}
                  </span>
                  <span>{task.completedSteps} completed</span>
                  <RuntimeTaskElapsed task={task} />
                </div>
                {task.taskId !== visibleRuntimeTasks[0]?.taskId ? (
                  <WorkPlan
                    plan={task.plan}
                    privateConversation={privateConversation}
                  />
                ) : null}
                {!task.plan?.steps.length && task.steps.length > 0 ? (
                  <ol className="luca-runtime-task-run__steps">
                    {task.steps.map((step) => (
                      <li data-state={step.state} key={step.label}>
                        <span
                          aria-hidden
                          className="luca-runtime-task-run__step-dot"
                        />
                        <span>{step.label}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="luca-work-tray__empty-step">
                    {runtimeTaskLabel(task)}
                  </p>
                )}
                {task.error ? (
                  <p className="luca-runtime-task-run__error">{task.error}</p>
                ) : null}
                {task.state === "queued" || task.state === "active" ? (
                  <button
                    className="luca-activity-item__action luca-runtime-task-run__action"
                    disabled={stoppingTaskIds.has(task.taskId)}
                    onClick={() => stopRuntimeTask(task)}
                    type="button"
                  >
                    <Square aria-hidden className="size-3" />
                    Stop task
                  </button>
                ) : null}
              </section>
            ))}
            {orderedItems.map((item) => (
              <section className="luca-work-tray__run" key={item.key}>
                <div className="luca-work-tray__run-heading">
                  <span>{item.name}</span>
                  <ActivityStateWord item={item} />
                </div>
                {item.steps.length > 0 ? (
                  <div className="luca-activity-steps__list">
                    {item.steps.map((step) => (
                      <ActivityStepLine
                        key={`${step.step}:${step.label}`}
                        live={isLiveState(item.state)}
                        step={step}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="luca-work-tray__empty-step">
                    {item.detail ?? conversationActivityLabel(item.state)}
                  </p>
                )}
              </section>
            ))}
          </div>
        </div>
      ) : null}
      <span aria-live="polite" className="sr-only">
        {liveAnnouncement}
      </span>
      <RuntimeTaskHandoffAnnouncer key={channelId} rows={handoffRows} />
    </section>
  );
}
