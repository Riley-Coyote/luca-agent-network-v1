import * as React from "react";
import { ChevronDown, ChevronUp, RotateCcw, Square, X } from "lucide-react";

import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { nextActivityWaitChangeMs } from "@/features/channels/ui/conversationAgentActivityShelf";
import { InRoomStack } from "@/features/channels/ui/roomStackNeedsSlot";
import { managedElapsedReadout } from "@/features/messages/lib/managedOperationalStatus";
import {
  retryRuntimeTask,
  type RuntimeTaskProjection,
} from "@/shared/api/tauriRuntimeTasks";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { HarnessLogo } from "@/shared/ui/HarnessLogo";
import { WorkPlan } from "@/shared/ui/WorkPlan";
import {
  followedAppName,
  ownWordsUnderAsk,
  runtimeTaskWords,
  taskNeedsYou,
} from "../lib/followedWords";
import { runtimeTaskAction } from "../lib/runtimeTaskPresentation";
import { useOpenCards } from "../waitingOnYouStore";
import { FollowedTag } from "./FollowedTag";

/**
 * Luca's own task in its conversation, drawn as the hand-off line is (WP-80,
 * Decided 8): the app's mark in the margin, the task's title at the chat's
 * size, the one small tag from the mapping, and its actions on the row's one
 * right edge. An open request in this conversation makes the tag say so
 * ("Needs your OK", "Has a question") rather than Working.
 */
export function RuntimeTaskOwnLine({
  expanded,
  onDismiss,
  onStop,
  onToggle,
  privateConversation,
  stopping,
  task,
}: {
  expanded: boolean;
  onDismiss: () => void;
  onStop: (task: RuntimeTaskProjection) => void;
  onToggle: () => void;
  privateConversation: boolean;
  stopping: boolean;
  task: RuntimeTaskProjection;
}) {
  const action = runtimeTaskAction(task);
  const { goAppTask } = useAppNavigation();
  // The new look only: the classic row has no margin to hang a mark in.
  const shellFrame = useShellFrameEnabled();
  const cards = useOpenCards();
  const needsYou = taskNeedsYou(task, cards);
  const said = runtimeTaskWords(task, { needsYou });
  // In a stack the ask it waits on is drawn above it: the row says it waits,
  // calmly, and never repeats the ask's mark (WP-80b round 2).
  const inStack = React.useContext(InRoomStack);
  const words = inStack ? ownWordsUnderAsk(said, needsYou) : said;
  const app = followedAppName(task.runtimeFamily);
  return (
    <div className="luca-runtime-task">
      <div
        className="luca-activity-item luca-handoff-item luca-runtime-task-item"
        data-activity-state={task.state}
        data-handoff-tone={words?.tone}
        data-testid={`own-task-row-${task.taskId}`}
      >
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
          className="luca-activity-item__state luca-runtime-task-item__open"
          onClick={onToggle}
          type="button"
        >
          <span className="sr-only">{app}: </span>
          <span className="luca-activity-item__label" title={task.summary}>
            {task.summary}
          </span>
          <RuntimeTaskElapsed task={task} />
          {words ? (
            <FollowedTag
              className="luca-activity-item__label luca-handoff-item__word"
              words={words}
            />
          ) : null}
        </button>
        <span className="luca-handoff-item__actions">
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
              aria-label={`${task.completedSteps} steps`}
              className="luca-activity-item__steps"
              onClick={onToggle}
              type="button"
            >
              <span>{task.completedSteps}</span>
              {expanded ? (
                <ChevronDown aria-hidden />
              ) : (
                <ChevronUp aria-hidden />
              )}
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
              Try again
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
        </span>
      </div>
      <WorkPlan
        plan={task.plan}
        privateConversation={privateConversation}
        settled={task.state !== "active" && task.state !== "queued"}
      />
    </div>
  );
}

/** How long the task has run, from the one elapsed formatter; it ticks only
 *  while the task runs, and only when the reading would change. */
export function RuntimeTaskElapsed({ task }: { task: RuntimeTaskProjection }) {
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
