import * as React from "react";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { mergeRuntimeTasks } from "@/features/capabilities/lib/runtimeTaskPresentation";
import {
  cancelRuntimeTask,
  type RuntimeTaskProjection,
} from "@/shared/api/tauriRuntimeTasks";

/**
 * Stop a runtime task, the one way the task card and Home both stop one
 * (WP-66 round 2, decision 5): one stop per task at a time, its receipt
 * checked against the task, then merged into the stored list `listOf` names
 * for that task; a stop that fails says so. `stopping` holds the tasks being
 * stopped now. Give a `listOf` that stays the same from render to render.
 */
export function useStopRuntimeTask(
  listOf: (task: RuntimeTaskProjection) => QueryKey,
) {
  const queryClient = useQueryClient();
  const stoppingTasks = React.useRef(new Set<string>());
  const [stoppingTaskIds, setStoppingTaskIds] = React.useState(
    () => new Set<string>(),
  );
  const stopRuntimeTask = React.useCallback(
    (task: RuntimeTaskProjection) => {
      if (stoppingTasks.current.has(task.taskId)) return;
      stoppingTasks.current.add(task.taskId);
      setStoppingTaskIds(new Set(stoppingTasks.current));
      void cancelRuntimeTask(task.taskId)
        .then((updated) => {
          if (
            updated.taskId !== task.taskId ||
            updated.conversationId !== task.conversationId
          ) {
            throw new Error("The task stop receipt could not be verified.");
          }
          // The exact command receipt still updates this task when its event
          // is missed; a newer subscribed terminal receipt continues to win.
          queryClient.setQueryData<RuntimeTaskProjection[]>(
            listOf(task),
            (current = []) => mergeRuntimeTasks(current, [updated]),
          );
        })
        .catch((cause: unknown) => {
          toast.error(
            cause instanceof Error
              ? cause.message
              : typeof cause === "string"
                ? cause
                : "The task could not be stopped. Its outcome is unchanged.",
          );
        })
        .finally(() => {
          stoppingTasks.current.delete(task.taskId);
          setStoppingTaskIds(new Set(stoppingTasks.current));
        });
    },
    [listOf, queryClient],
  );
  return {
    stop: stopRuntimeTask,
    stopping: stoppingTaskIds as ReadonlySet<string>,
  };
}
