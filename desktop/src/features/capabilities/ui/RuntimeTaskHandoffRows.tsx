import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RotateCcw, X } from "lucide-react";

import { useCommunities } from "@/features/communities/useCommunities";
import { channelMessagesKey } from "@/features/messages/lib/messageQueryKeys";
import { useIdentityQuery } from "@/shared/api/hooks";
import {
  openRuntimeTaskSession,
  retryRuntimeTask,
  type RuntimeTaskProjection,
} from "@/shared/api/tauriRuntimeTasks";
import type { RelayEvent } from "@/shared/api/types";
import { HarnessLogo } from "@/shared/ui/HarnessLogo";
import { normalizePubkey } from "@/shared/lib/pubkey";
import {
  type HandoffRow,
  handoffAnnouncement,
  handoffRow,
  visibleHandoffRows,
} from "../lib/runtimeTaskHandoff";
import {
  TASK_NOTICE_KEY,
  dismissTaskNotices,
  readTaskNoticeMemory,
  taskNoticeScope,
  visibleTaskNotices,
  writeTaskNoticeMemory,
} from "../lib/runtimeTaskNotices";

const NOTICES_CHANGED = "polyphonic:runtime-task-notices-changed";

/** The newest message the owner wrote in this conversation, in seconds. */
function latestOwnerMessageSeconds(
  messages: readonly RelayEvent[] | undefined,
  owner: string,
): number | null {
  let latest: number | null = null;
  for (const message of messages ?? []) {
    if (normalizePubkey(message.pubkey) !== owner) continue;
    if (latest === null || message.created_at > latest)
      latest = message.created_at;
  }
  return latest;
}

/**
 * The hand-offs a conversation shows in its "Current work" panel.
 *
 * A delivered row leaves when the owner writes their next message here. A
 * row that went wrong stays until it is dismissed, and its dismissal is the
 * same acknowledgement the rail reads, so it is closed everywhere at once.
 */
export function useRuntimeTaskHandoffRows({
  channelId,
  dismissed,
  enabled,
  tasks,
}: {
  channelId: string | null;
  dismissed: ReadonlySet<string>;
  enabled: boolean;
  tasks: readonly RuntimeTaskProjection[];
}) {
  const queryClient = useQueryClient();
  const ownerPubkey = useIdentityQuery().data?.pubkey ?? "";
  const owner = normalizePubkey(ownerPubkey);
  const { activeCommunity } = useCommunities();
  // The same scope the notice and the rail keep their acknowledgements under.
  const scope = taskNoticeScope(ownerPubkey, activeCommunity?.id ?? "");
  const since = React.useRef(Date.now());
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0);

  React.useEffect(() => {
    if (!enabled) return;
    const storageChanged = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(TASK_NOTICE_KEY))
        refresh();
    };
    window.addEventListener("storage", storageChanged);
    window.addEventListener(NOTICES_CHANGED, refresh);
    return () => {
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener(NOTICES_CHANGED, refresh);
    };
  }, [enabled]);

  const memory = React.useMemo(() => {
    void revision;
    return readTaskNoticeMemory(localStorage, scope, since.current);
  }, [revision, scope]);

  // Read only while a delivered row could be waiting for that message.
  const watchingMessages =
    enabled &&
    Boolean(channelId) &&
    Boolean(owner) &&
    tasks.some(
      (task) =>
        !dismissed.has(task.taskId) &&
        handoffRow(task)?.leavesOnNextMessage === true,
    );
  const subscribe = React.useCallback(
    (changed: () => void) =>
      watchingMessages
        ? queryClient.getQueryCache().subscribe(changed)
        : () => undefined,
    [queryClient, watchingMessages],
  );
  const latestOwnerSeconds = React.useSyncExternalStore(subscribe, () =>
    watchingMessages && channelId
      ? latestOwnerMessageSeconds(
          queryClient.getQueryData<RelayEvent[]>(channelMessagesKey(channelId)),
          owner,
        )
      : null,
  );

  const rows = React.useMemo(
    () =>
      enabled
        ? visibleHandoffRows(tasks, {
            dismissed,
            latestOwnerMessageSeconds: latestOwnerSeconds,
            currentProblem: (task) =>
              visibleTaskNotices([task], memory).length > 0,
          })
        : [],
    [dismissed, enabled, latestOwnerSeconds, memory, tasks],
  );

  const acknowledge = React.useCallback(
    (taskId: string) => {
      const task = tasks.find((each) => each.taskId === taskId);
      if (!task || !handoffRow(task)?.problem) return;
      try {
        const latest = readTaskNoticeMemory(localStorage, scope, since.current);
        writeTaskNoticeMemory(
          localStorage,
          scope,
          dismissTaskNotices(latest, [task]),
        );
        window.dispatchEvent(
          new CustomEvent(NOTICES_CHANGED, { detail: { scope } }),
        );
      } catch {
        // The row still closes for this session without browser storage.
      }
    },
    [scope, tasks],
  );

  return { acknowledge, rows };
}

/** One hand-off, drawn as the panel's other rows are: mark, label, word. */
export function RuntimeTaskHandoffLine({
  onDismiss,
  row,
}: {
  onDismiss: (taskId: string) => void;
  row: HandoffRow;
}) {
  const [opening, setOpening] = React.useState(false);
  return (
    <div className="luca-activity-shelf__handoff">
      <div
        className="luca-activity-item luca-handoff-item"
        data-handoff-stage={row.stage}
        data-testid={`handoff-row-${row.taskId}`}
      >
        <span aria-hidden className="luca-handoff-item__mark">
          <HarnessLogo
            appearance="brand"
            decorative
            harness={row.runtimeFamily === "codex" ? "codex" : "claude"}
            size={14}
          />
        </span>
        <span className="luca-activity-item__state">
          <span className="luca-activity-item__label">{row.label}</span>
          <span className="luca-activity-item__label luca-handoff-item__word">
            {row.word}
          </span>
        </span>
        {row.canOpen ? (
          <button
            className="luca-activity-item__action"
            disabled={opening}
            onClick={() => {
              setOpening(true);
              void openRuntimeTaskSession(row.taskId)
                .catch(() => undefined)
                .finally(() => setOpening(false));
            }}
            type="button"
          >
            Open in {row.app}
          </button>
        ) : null}
        {row.canRetry ? (
          <button
            className="luca-activity-item__action"
            onClick={() => void retryRuntimeTask(row.taskId)}
            type="button"
          >
            <RotateCcw aria-hidden className="size-3" />
            Retry
          </button>
        ) : null}
        {row.dismissable ? (
          <button
            aria-label={`Dismiss ${row.label}`}
            className="luca-activity-item__action"
            onClick={() => onDismiss(row.taskId)}
            type="button"
          >
            <X aria-hidden className="size-3" />
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** Says a row's word once when it appears or changes; never on first paint. */
export function RuntimeTaskHandoffAnnouncer({
  rows,
}: {
  rows: readonly HandoffRow[];
}) {
  const spoken = React.useRef<Map<string, string> | null>(null);
  const [message, setMessage] = React.useState("");
  React.useEffect(() => {
    const previous = spoken.current;
    spoken.current = new Map(rows.map((row) => [row.taskId, row.word]));
    if (previous) {
      const next = handoffAnnouncement(previous, rows);
      if (next) setMessage(next);
    }
  }, [rows]);
  return (
    <span aria-live="polite" className="sr-only">
      {message}
    </span>
  );
}
