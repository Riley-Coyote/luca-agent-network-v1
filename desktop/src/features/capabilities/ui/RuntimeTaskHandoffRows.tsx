import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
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
import "./handoffAsked.css";
import { FollowedTag } from "./FollowedTag";
import { wantsALook } from "../lib/followedWords";
import { normalizePubkey } from "@/shared/lib/pubkey";
import {
  type HandoffRow,
  handoffAccessibleNames,
  handoffTooltip,
  handoffAnnouncement,
  handoffRowsSharingName,
  handoffRevision,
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

/** Which hand-offs the owner dismissed, and in what state: browser storage,
 *  per owner and community, so a dismissed row stays gone after a reload. */
const HANDOFF_DISMISSED_KEY = "polyphonic.runtime-task-handoffs.v1";
/** Enough for every recent hand-off; the oldest dismissals fall off. */
const HANDOFF_DISMISSED_LIMIT = 200;

type HandoffDismissals = Record<string, string>;

function handoffKey(task: RuntimeTaskProjection): string {
  return JSON.stringify([task.conversationId, task.taskId]);
}

function readHandoffDismissals(scope: string): HandoffDismissals {
  try {
    const value = JSON.parse(
      localStorage.getItem(`${HANDOFF_DISMISSED_KEY}:${scope}`) ?? "null",
    );
    if (!value || typeof value !== "object") return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

function writeHandoffDismissals(scope: string, dismissals: HandoffDismissals) {
  const entries = Object.entries(dismissals).slice(-HANDOFF_DISMISSED_LIMIT);
  localStorage.setItem(
    `${HANDOFF_DISMISSED_KEY}:${scope}`,
    JSON.stringify(Object.fromEntries(entries)),
  );
}

/** The newest message the owner sent in this conversation, in seconds. A
 *  message still sending, or one that failed to send, is not sent yet. */
function latestOwnerMessageSeconds(
  messages: readonly RelayEvent[] | undefined,
  owner: string,
): number | null {
  let latest: number | null = null;
  for (const message of messages ?? []) {
    if (normalizePubkey(message.pubkey) !== owner) continue;
    if (message.pending || message.sendFailed) continue;
    if (latest === null || message.created_at > latest)
      latest = message.created_at;
  }
  return latest;
}

/**
 * The hand-offs a conversation shows in its "Current work" panel.
 *
 * A delivered row leaves when the owner's next message here is sent. A row
 * that went wrong stays until it is dismissed, and its dismissal is the same
 * acknowledgement the rail reads, so it is closed everywhere at once. A
 * dismissal covers the hand-off only in the state it was in.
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
      if (
        event.key === null ||
        event.key.startsWith(TASK_NOTICE_KEY) ||
        event.key.startsWith(HANDOFF_DISMISSED_KEY)
      )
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
  // This window's own dismissals, kept even where browser storage is not.
  const [localDismissals, setLocalDismissals] =
    React.useState<HandoffDismissals>({});
  const dismissals = React.useMemo(() => {
    void revision;
    return { ...readHandoffDismissals(scope), ...localDismissals };
  }, [localDismissals, revision, scope]);

  // Read only while a delivered row could be waiting for that message.
  const watchingMessages =
    enabled &&
    Boolean(channelId) &&
    Boolean(owner) &&
    tasks.some(
      (task) =>
        !dismissed.has(task.taskId) &&
        !dismissals[handoffKey(task)] &&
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
            dismissedRevision: (task) => dismissals[handoffKey(task)] ?? null,
            latestOwnerMessageSeconds: latestOwnerSeconds,
            currentProblem: (task) =>
              visibleTaskNotices([task], memory).length > 0,
          })
        : [],
    [dismissals, dismissed, enabled, latestOwnerSeconds, memory, tasks],
  );

  const dismiss = React.useCallback(
    (taskId: string) => {
      const task = tasks.find((each) => each.taskId === taskId);
      const row = task ? handoffRow(task) : null;
      if (!task || !row?.dismissable) return;
      const key = handoffKey(task);
      const at = handoffRevision(task);
      setLocalDismissals((current) => ({ ...current, [key]: at }));
      try {
        const stored = readHandoffDismissals(scope);
        delete stored[key];
        writeHandoffDismissals(scope, { ...stored, [key]: at });
      } catch {
        // The row still closes for this window without browser storage.
      }
      // A row that wants a look is the rail's issue too: closing it here
      // closes it there.
      if (!row.problem && !wantsALook(row)) return;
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

  return { dismiss, rows };
}

/** One hand-off, drawn as the panel's other rows are: mark, label, the
 *  mapping's tag (WP-80), its actions on the row's one right edge. */
export function RuntimeTaskHandoffLine({
  asked = false,
  name,
  onDismiss,
  row,
  tooltip,
}: {
  /** Show what was asked after the name: another row showing shares it. */
  asked?: boolean;
  /** The row's name for its buttons, unique among the rows showing. */
  name: string;
  onDismiss: (taskId: string) => void;
  row: HandoffRow;
  /** What a pointer's hover shows: the full label and what was asked. */
  tooltip: string;
}) {
  const [opening, setOpening] = React.useState(false);
  const navigate = useNavigate();
  return (
    <div className="luca-activity-shelf__handoff">
      <div
        className="luca-activity-item luca-handoff-item"
        data-handoff-stage={row.stage}
        data-handoff-tone={row.tone}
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
          {/* The mark names the app to the eye; a screen reader hears it. */}
          <span className="sr-only">{row.app}: </span>
          {/* The name is the way in: the app's page here with this session
           * open, by the address Home already uses (?task=). */}
          <button
            aria-label={`Go to ${name}`}
            className="luca-activity-item__label luca-handoff-item__name"
            data-testid={`handoff-name-${row.taskId}`}
            onClick={() =>
              void navigate({
                to: "/apps/$appId",
                params: {
                  appId: row.runtimeFamily === "codex" ? "codex" : "claude",
                },
                search: { task: row.taskId },
              })
            }
            title={tooltip}
            type="button"
          >
            <span className="luca-handoff-item__shown">{row.shown}</span>
            {asked ? (
              <span className="luca-handoff-item__asked">
                {" · "}
                {row.summary}
              </span>
            ) : null}
          </button>
          <FollowedTag
            className="luca-activity-item__label luca-handoff-item__word"
            words={row.words}
          />
        </span>
        {/* Holds its width when it is empty, so the word never moves when
         * Dismiss appears. */}
        <span className="luca-handoff-item__actions">
          {row.canOpen ? (
            <button
              aria-label={`Open ${name}, in ${row.app}`}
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
              aria-label={`Try again: ${name}`}
              className="luca-activity-item__action"
              onClick={() => void retryRuntimeTask(row.taskId)}
              type="button"
            >
              <RotateCcw aria-hidden className="size-3" />
              Try again
            </button>
          ) : null}
          {row.dismissable ? (
            <button
              aria-label={`Dismiss ${name}`}
              className="luca-activity-item__action"
              onClick={() => onDismiss(row.taskId)}
              type="button"
            >
              <X aria-hidden className="size-3" />
              Dismiss
            </button>
          ) : null}
        </span>
      </div>
    </div>
  );
}

/** For each row showing: its name for its buttons (unique, with what was
 *  asked and its state), its tooltip (label and what was asked), and whether
 *  it shows what was asked after its name (only where two rows showing
 *  share a name). */
export function useHandoffAccessibleNames(rows: readonly HandoffRow[]) {
  return React.useMemo(() => {
    const names = handoffAccessibleNames(rows);
    const sharing = handoffRowsSharingName(rows);
    return {
      of: (row: HandoffRow) => ({
        asked: sharing.has(row.taskId),
        name: names.get(row.taskId) ?? row.label,
        tooltip: handoffTooltip(row),
      }),
    };
  }, [rows]);
}

/**
 * Says a row's word once when the app changes it while the conversation is
 * open. What was there when it opened is never read out, however late it
 * arrives. Keyed by conversation, so each one opens afresh.
 */
export function RuntimeTaskHandoffAnnouncer({
  rows,
}: {
  rows: readonly HandoffRow[];
}) {
  const openedAt = React.useRef(Date.now());
  const spoken = React.useRef(new Map<string, string>());
  const [message, setMessage] = React.useState("");
  React.useEffect(() => {
    const next = handoffAnnouncement(spoken.current, rows, openedAt.current);
    spoken.current = new Map(rows.map((row) => [row.taskId, row.word]));
    if (next) setMessage(next);
  }, [rows]);
  return (
    <span
      aria-live="polite"
      className="sr-only"
      data-testid="handoff-announcer"
    >
      {message}
    </span>
  );
}
