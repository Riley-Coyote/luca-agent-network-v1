import * as React from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Folder,
  MoreHorizontal,
  Play,
  Plus,
  Square,
  X,
} from "lucide-react";

import { HarnessFace } from "@/app/shell/placeRails/placeFaces";
import { ManagedPermissionCard } from "@/features/agents/ui/ManagedPermissionCard";
import { retainOptimisticSendError } from "@/features/messages/lib/retainedOptimisticSendError";
import { MessageComposer } from "@/features/messages/ui/MessageComposer";
import {
  RuntimeTaskConfirmationCard,
  type RuntimeTaskConfirmationDetails,
  type RuntimeTaskDraft,
} from "@/features/capabilities/ui/RuntimeTaskConfirmationCard";
import type {
  HarnessRuntimeFamily,
  HarnessSessionDetail as HarnessSessionDetailData,
} from "@/shared/api/tauriHarnessDashboard";
import {
  getRuntimeTaskResult,
  openRuntimeTaskSession,
  type RuntimeTaskProjection,
  type StartRuntimeTaskInput,
} from "@/shared/api/tauriRuntimeTasks";
import type { PendingManagedPermission } from "@/shared/api/types";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { cn } from "@/shared/lib/cn";
import { Markdown } from "@/shared/ui/markdown";
import {
  canOpenHarnessTask,
  canStopHarnessTask,
  harnessComposerAudience,
  harnessDraftKey,
  harnessTaskLine,
  sameHarnessWords,
  type HarnessPlace,
  type HarnessRow,
} from "./model";
import { useHarnessSnapshot } from "./hooks";
import { captureHarnessDispatch, type HarnessSnapshot } from "./requestGuard";

/**
 * A message the person sent from this page, shown as their own bubble from
 * the moment they press Send until the session's own copy arrives.
 */
export type HarnessOwnSend = {
  id: string;
  /** The view it was sent from: a session's selection key, or "new". */
  target: string;
  text: string;
  status: "sending" | "delivered" | "failed";
  /** How many of the session's own turns already read this text at Send. */
  seen: number;
};

/** The chat's body type, as a resident's message sets it. */
const PROSE = "conversation-prose max-w-full text-foreground type-body";

/** The composer's scroll edge under the frame: five blurs and the dim. */
const SCROLL_EDGE_LAYERS = (
  <>
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-blur" />
    <span className="luca-scroll-edge-dim" />
  </>
);

function keyedItems<T>(items: readonly T[], identity: (item: T) => string) {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const id = identity(item);
    const occurrence = occurrences.get(id) ?? 0;
    occurrences.set(id, occurrence + 1);
    return { item, key: `${id}:${occurrence}` };
  });
}

/** How many of the person's turns in a read say exactly this. */
function ownTurnsSaying(
  transcript: HarnessSessionDetailData | null,
  text: string,
): number {
  return (transcript?.messages ?? []).filter(
    (message) =>
      message.role === "user" && sameHarnessWords(message.text, text),
  ).length;
}

function folderName(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;
}

/** Keys that scroll a page. */
const SCROLL_KEYS = new Set([
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  " ",
]);

function typingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement)
  );
}

/** Within this of the newest line counts as reading the newest. */
const NEAR_NEWEST = 32;

/**
 * The page opens at the newest message and follows it. Following is the
 * person's intent, so only the person stops it: their own wheel, touch,
 * scrolling key or scrollbar drag has to leave the pane more than 32px from
 * the newest. Their input that leaves it within 32px, or doesn't move it at
 * all, changes nothing. It starts again when their input brings the pane
 * within 32px, when the pane is exactly at the newest for any reason, and
 * always when they send. A scroll that isn't the person's changes nothing by
 * itself. While following, every change in the messages' height, the box's
 * height or the pane's size ends at the newest.
 *
 * Which scrolls are the person's: their input marks the pane as theirs to
 * move, and the mark lasts until the next send or change of size (or, for a
 * finger or the scrollbar, until it lets go), so it never carries over to a
 * scroll the page makes after either.
 *
 * The box sits over the messages, so the pane's bottom padding is the box's
 * height; it is set in the same step that follows. Each session keeps its
 * place while the page is open. Returns a way to bring the newest into view
 * (the person's own send does).
 */
function useStayAtNewest(
  scrollRef: React.RefObject<HTMLElement | null>,
  columnRef: React.RefObject<HTMLElement | null>,
  dockRef: React.RefObject<HTMLElement | null>,
  placeKey: string | null,
  places: Map<string, HarnessPlace>,
) {
  const follow = React.useRef<() => void>(() => undefined);
  React.useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const column = columnRef.current;
    const dock = dockRef.current;
    if (!scroller || !column) return;
    const saved = placeKey ? places.get(placeKey) : undefined;
    let following = !saved || saved.atNewest;
    // A place to return to, once the messages are tall enough to hold it.
    let restoring = saved && !saved.atNewest ? saved.scrollTop : null;
    let padding = -1;
    // The person's own input is moving the pane; a finger or the scrollbar
    // still held keeps it theirs through a change of size.
    let personal = false;
    let holding = false;
    const toNewest = () => {
      scroller.scrollTop = scroller.scrollHeight;
    };
    const fromNewest = () =>
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const remember = () => {
      if (placeKey)
        places.set(placeKey, {
          atNewest: following,
          scrollTop: scroller.scrollTop,
        });
    };
    // Something changed size: the room under the box, then where to be.
    const settle = () => {
      personal = holding;
      const room = dock ? Math.ceil(dock.getBoundingClientRect().height) : 0;
      if (room !== padding) {
        padding = room;
        scroller.style.paddingBottom = `${room}px`;
      }
      if (restoring !== null) {
        if (scroller.scrollHeight - scroller.clientHeight >= restoring) {
          scroller.scrollTop = restoring;
          restoring = null;
        }
      } else if (following) toNewest();
      remember();
    };
    const mine = () => {
      personal = true;
      restoring = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (typingTarget(event.target) || !SCROLL_KEYS.has(event.key)) return;
      const target = event.target;
      if (
        target === document.body ||
        target === document.documentElement ||
        (target instanceof Node && scroller.contains(target))
      )
        mine();
    };
    // The scrollbar belongs to the pane itself, not to anything inside it.
    const onPointerDown = (event: PointerEvent) => {
      if (event.target !== scroller) return;
      holding = true;
      mine();
    };
    const onTouchStart = () => {
      holding = true;
      mine();
    };
    const letGo = () => {
      holding = false;
    };
    const onScroll = () => {
      const distance = fromNewest();
      if (distance <= 1) following = true;
      else if (personal) following = distance <= NEAR_NEWEST;
      remember();
    };
    follow.current = () => {
      personal = holding;
      restoring = null;
      following = true;
      toNewest();
      remember();
    };
    settle();
    const observer = new ResizeObserver(settle);
    observer.observe(column);
    if (dock) observer.observe(dock);
    // The pane's own size (a window resize); its border box, so the padding
    // set above is not itself a change.
    observer.observe(scroller, { box: "border-box" });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("wheel", mine, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", letGo);
    window.addEventListener("pointercancel", letGo);
    window.addEventListener("touchend", letGo);
    window.addEventListener("touchcancel", letGo);
    document.addEventListener("keydown", onKey);
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", mine);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", letGo);
      window.removeEventListener("pointercancel", letGo);
      window.removeEventListener("touchend", letGo);
      window.removeEventListener("touchcancel", letGo);
      document.removeEventListener("keydown", onKey);
      scroller.style.paddingBottom = "";
      follow.current = () => undefined;
    };
  }, [scrollRef, columnRef, dockRef, placeKey, places]);
  return React.useCallback(() => follow.current(), []);
}

function Turn({
  own,
  label,
  content,
  children,
}: {
  own: boolean;
  label: string;
  content: string;
  children?: React.ReactNode;
}) {
  return (
    <article className="hws-turn" data-role={own ? "own" : "other"}>
      <h3 className="sr-only">{label}</h3>
      {own ? (
        <div className="hws-plate">
          <Markdown className={PROSE} content={content} />
        </div>
      ) : (
        <Markdown className={PROSE} content={content} />
      )}
      {children}
    </article>
  );
}

export function HarnessSessionDetail({
  runtimeFamily,
  row,
  goneRow = null,
  sourceId,
  newTask,
  folder,
  pickingFolder,
  conversationId,
  residentPubkey,
  ownerScope,
  transcript,
  revision,
  canStart,
  targetFresh,
  listFailed = false,
  listReading = false,
  sending,
  pending,
  notice,
  ownSends,
  places,
  onPickFolder,
  onBack,
  onStart,
  onRefresh,
  onAskLuca,
  onDispatch,
  onStop,
  onNotice,
  onOwnSend,
  onOwnSendSettled,
  onOwnSendGone,
  onOwnSendArrived,
  onReadAgain,
}: {
  runtimeFamily: HarnessRuntimeFamily;
  row: HarnessRow | null;
  /** The selected row after it left the list: it keeps its place and says so. */
  goneRow?: HarnessRow | null;
  sourceId: string | null;
  newTask: boolean;
  folder: string;
  pickingFolder: boolean;
  conversationId: string | null;
  residentPubkey: string | null;
  ownerScope: string;
  transcript: HarnessSnapshot<HarnessSessionDetailData>;
  revision: number;
  canStart: boolean;
  targetFresh: boolean;
  /** The session list couldn't be read: the box waits, and says why. */
  listFailed?: boolean;
  /** A read of the session list is in flight. */
  listReading?: boolean;
  sending: boolean;
  /** Every approval waiting anywhere; this pane draws only its task's own. */
  pending: readonly PendingManagedPermission[];
  /** A failure that has no other place to be said, shown above the box. */
  notice: string;
  /** What the person sent from this view and the session hasn't shown yet. */
  ownSends: readonly HarnessOwnSend[];
  /** Each session's place in its messages, kept while the page is open. */
  places: Map<string, HarnessPlace>;
  onPickFolder: () => void;
  onBack: () => void;
  onStart: () => void;
  onRefresh: () => void;
  onAskLuca?: () => void;
  onDispatch: (input: StartRuntimeTaskInput) => Promise<RuntimeTaskProjection>;
  onStop: () => void;
  onNotice: (notice: string) => void;
  onOwnSend: (send: Omit<HarnessOwnSend, "id" | "status">) => string;
  onOwnSendSettled: (id: string, status: HarnessOwnSend["status"]) => void;
  onOwnSendGone: (id: string) => void;
  /** One copy of a sent message arrived: retire that bubble, oldest first. */
  onOwnSendArrived: (id: string) => void;
  /** Read this one session again. */
  onReadAgain: () => void;
}) {
  const name = runtimeFamily === "codex" ? "Codex" : "Claude Code";
  const shellFrame = useShellFrameEnabled();
  const fixedAudience = React.useMemo(
    () => harnessComposerAudience(residentPubkey),
    [residentPubkey],
  );
  const [menu, setMenu] = React.useState(false);
  const [confirmation, setConfirmation] =
    React.useState<RuntimeTaskDraft | null>(null);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const scrollRef = React.useRef<HTMLElement | null>(null);
  const columnRef = React.useRef<HTMLDivElement | null>(null);
  const dockRef = React.useRef<HTMLDivElement | null>(null);
  const task = row?.task ?? null;
  const taskId = task?.taskId ?? null;
  const taskFinished = Boolean(
    task &&
      ["succeeded", "stopped", "failed", "interrupted"].includes(task.state),
  );
  const loadResult = React.useCallback(
    () =>
      taskId
        ? getRuntimeTaskResult(taskId)
        : Promise.reject(new Error("No task selected.")),
    [taskId],
  );
  // A finished task's record needs no native session, connection or visible
  // window: it is read when opened, when the task changes, and on refresh.
  const taskResult = useHarnessSnapshot({
    enabled: Boolean(taskId && taskFinished),
    load: loadResult,
    key: `task-result:${taskId ?? "none"}`,
    revision: `${revision}:${task?.updatedAt ?? ""}`,
  });
  React.useEffect(() => {
    if (!menu) return;
    // Opening the menu takes focus into it, so the keyboard can choose.
    menuRef.current
      ?.querySelector<HTMLButtonElement>(".hws-session-menu button")
      ?.focus();
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !menuRef.current?.contains(event.target)
      )
        setMenu(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [menu]);
  const followNewest = useStayAtNewest(
    scrollRef,
    columnRef,
    dockRef,
    newTask ? "new" : (row?.id ?? null),
    places,
  );
  const folderChipRef = React.useRef<HTMLButtonElement | null>(null);
  const folderMissing = newTask && !folder;
  // Return with no folder sends nothing and keeps the words; it takes the
  // person to the one thing still missing, the folder chip. Caught before the
  // editor sees it, so the editor neither sends nor breaks the line.
  const holdReturn = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      !folderMissing ||
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      !(event.target instanceof HTMLElement) ||
      !event.target.isContentEditable
    )
      return;
    event.preventDefault();
    folderChipRef.current?.focus();
  };

  const exactSession = row?.session ?? null;
  const canSend =
    !newTask && Boolean(exactSession?.canSend && sourceId && targetFresh);
  const ownedWorking = Boolean(
    task &&
      task.controlOwner !== "native_app" &&
      ["queued", "active", "stopping"].includes(task.state),
  );
  const draftKey = harnessDraftKey(
    runtimeFamily,
    conversationId,
    residentPubkey,
    newTask ? "new" : (row?.id ?? "none"),
    ownerScope,
  );
  const ownTarget = newTask ? "new" : (exactSession?.selectionKey ?? null);
  // The session's own copy replaces the bubble: never two of one message. One
  // copy retires one bubble, the oldest: a bubble counts as arrived only once
  // more copies came than the earlier bubbles with its words still wait for.
  const arrivedSends = newTask
    ? []
    : ownSends.filter((send, index) => {
        if (send.status === "failed") return false;
        const waitingBefore = ownSends
          .slice(0, index)
          .filter(
            (earlier) =>
              earlier.status !== "failed" &&
              sameHarnessWords(earlier.text, send.text),
          ).length;
        return (
          ownTurnsSaying(transcript.value, send.text) - send.seen >
          waitingBefore
        );
      });
  const shownSends = ownSends.filter((send) => !arrivedSends.includes(send));
  // Oldest first, one at a time: the next retires on the next render.
  const firstArrived = arrivedSends[0]?.id ?? null;
  React.useEffect(() => {
    if (firstArrived) onOwnSendArrived(firstArrived);
  }, [firstArrived, onOwnSendArrived]);

  const capturedSend = React.useRef<Readonly<StartRuntimeTaskInput> | null>(
    null,
  );
  const captureSend = () => {
    capturedSend.current =
      conversationId &&
      residentPubkey &&
      (newTask
        ? canStart && Boolean(folder)
        : canSend && exactSession && sourceId)
        ? captureHarnessDispatch({
            conversationId,
            residentPubkey,
            runtimeFamily,
            summary: "",
            prompt: "",
            workingFolder: newTask
              ? folder
              : (exactSession?.workingFolder ?? ""),
            permissionMode: "normal",
            operation: newTask ? "new_task" : "send_message",
            ...(newTask
              ? {}
              : { sourceId, sessionId: exactSession?.sessionId }),
          })
        : null;
    return null;
  };
  const send = async (
    content: string,
    _mentions: string[],
    mediaTags?: string[][],
  ) => {
    const target = capturedSend.current;
    capturedSend.current = null;
    if (!content.trim()) return;
    if (mediaTags?.length)
      throw new Error(
        "This page takes text only. Remove attachments before sending.",
      );
    if (!ownTarget) throw new Error("Pick a session first.");
    const own = onOwnSend({
      target: ownTarget,
      text: content,
      seen: ownTurnsSaying(transcript.value, content),
    });
    // Your own message always brings the pane to the newest.
    followNewest();
    try {
      if (!target)
        throw new Error("This session isn’t ready yet. Nothing was sent.");
      if (newTask) {
        if (!canStart || !folder)
          throw new Error("Choose a folder before sending.");
      } else if (
        !canSend ||
        !exactSession ||
        !sourceId ||
        target.sourceId !== sourceId ||
        target.sessionId !== exactSession.sessionId
      )
        throw new Error("This session isn’t ready yet. Nothing was sent.");
      const started = await onDispatch({
        ...target,
        summary: content.trim().slice(0, 160),
        prompt: content,
      });
      if (newTask) {
        // The new task's own record now carries these words.
        onOwnSendGone(own);
        return;
      }
      onOwnSendSettled(
        own,
        started.state === "failed" || started.state === "interrupted"
          ? "failed"
          : "delivered",
      );
    } catch (error) {
      onOwnSendSettled(own, "failed");
      // The bubble keeps the words and owns Try again; the box stays clear.
      const failure =
        error instanceof Error
          ? error
          : new Error(typeof error === "string" ? error : "Not delivered.");
      if (conversationId) retainOptimisticSendError(failure, conversationId);
      throw failure;
    }
  };
  const tryAgain = (failed: HarnessOwnSend) => {
    if (sending) return;
    onOwnSendGone(failed.id);
    // The same order as the box: capture this target, then verify and send.
    captureSend();
    void send(failed.text, []).catch(() => undefined);
  };
  const reviewContinuation = () => {
    if (
      !exactSession ||
      !sourceId ||
      !conversationId ||
      !residentPubkey ||
      !targetFresh
    )
      return;
    setConfirmation({
      conversationId,
      residentPubkey,
      residentName: "Luca",
      runtimeFamily,
      summary: row?.title ?? "this session",
      prompt: "Continue this session from where we left off.",
      operation: "continue_session",
      sourceId,
      sessionId: exactSession.sessionId,
      targetWorkingFolder: exactSession.workingFolder,
    });
  };
  const confirmContinuation = async (
    details: RuntimeTaskConfirmationDetails,
  ) => {
    if (
      !confirmation ||
      !targetFresh ||
      details.sourceId !== sourceId ||
      details.sessionId !== exactSession?.sessionId
    ) {
      throw new Error(
        "The session selection changed. Close this review and select the session again.",
      );
    }
    await onDispatch({
      conversationId: confirmation.conversationId,
      residentPubkey: confirmation.residentPubkey,
      runtimeFamily: details.runtimeFamily,
      summary: confirmation.summary,
      prompt: confirmation.prompt,
      workingFolder: details.workingFolder,
      permissionMode: "normal",
      operation: "continue_session",
      sourceId: details.sourceId,
      sessionId: details.sessionId,
    });
  };
  const openInApp = () => {
    if (!canOpenHarnessTask(task)) return;
    void openRuntimeTaskSession(task.taskId).catch((error: unknown) =>
      onNotice(
        error instanceof Error
          ? error.message
          : `This chat could not be opened in ${name}.`,
      ),
    );
  };

  if (!row && !newTask && goneRow)
    return (
      <>
        <header className="hws-detail-head">
          <button
            className="hws-back"
            type="button"
            onClick={onBack}
            aria-label="Back to sessions"
          >
            <ArrowLeft size={16} aria-hidden />
          </button>
          <div>
            <h2 title={goneRow.title}>{goneRow.title}</h2>
            <p title={goneRow.workingFolder || undefined}>
              <Folder size={12} aria-hidden />
              {goneRow.workingFolder
                ? folderName(goneRow.workingFolder)
                : "Folder not found"}
            </p>
          </div>
        </header>
        <section className="hws-transcript" aria-label="Session messages">
          <div className="hws-column">
            <p className="hws-inline-status" role="status">
              This session is no longer in {name}’s list.
            </p>
          </div>
        </section>
      </>
    );
  if (!row && !newTask)
    return (
      <div className="hws-no-detail">
        <HarnessFace runtimeId={runtimeFamily} />
        <h2>Your {name} workspace</h2>
        <p>Start a task, or choose a session to pick up its conversation.</p>
        <button
          className="hws-primary"
          type="button"
          onClick={onStart}
          disabled={!canStart}
        >
          <Plus size={14} aria-hidden /> New task
        </button>
      </div>
    );

  const messages = newTask ? [] : (transcript.value?.messages ?? []);
  const lastTurn = messages.at(-1);
  // Something true right now, in this order: a task Polyphonic runs (or how
  // it ended); else work running in the other app after a delivered message.
  // An approval in this task's own conversation waits on the person: it is
  // drawn here, at the end of the messages, and the task says "Needs you". A
  // message handed to the other app has its approvals there, not here.
  const taskPending =
    !newTask && task && task.controlOwner !== "native_app"
      ? pending.filter(
          (item) =>
            item.request.conversationId === task.conversationId &&
            item.request.residentPubkey.toLowerCase() ===
              task.residentPubkey.toLowerCase(),
        )
      : [];
  const needsYou = taskPending.length > 0;
  const taskLine = newTask ? null : harnessTaskLine(task, new Date(), needsYou);
  // Claimed only while what it rests on was read: never after a failed read.
  const nativeRunning =
    !newTask &&
    !taskLine &&
    !transcript.error &&
    task?.controlOwner === "native_app" &&
    task.state === "awaiting_native" &&
    (shownSends.some((each) => each.status === "delivered") ||
      lastTurn?.role === "user");
  const boxShown = newTask || (exactSession?.canSend && !listFailed);
  const resumeShown =
    !newTask && exactSession?.canContinue && !ownedWorking && !confirmation;
  const quietLine = boxShown
    ? null
    : resumeShown
      ? null
      : exactSession?.canSend && listFailed
        ? "unread"
        : !exactSession && taskFinished
          ? "record"
          : ownedWorking || confirmation
            ? null
            : "other";
  const folderChip = newTask ? (
    <button
      ref={folderChipRef}
      className="hws-folder-picker"
      type="button"
      onClick={onPickFolder}
      disabled={pickingFolder || sending}
      title={folder || undefined}
    >
      <Folder size={13} aria-hidden />
      <span>{folder ? folderName(folder) : "Choose a folder"}</span>
    </button>
  ) : undefined;
  const canOpen = canOpenHarnessTask(task);

  return (
    <>
      <header className="hws-detail-head">
        <button
          className="hws-back"
          type="button"
          onClick={onBack}
          aria-label="Back to sessions"
        >
          <ArrowLeft size={16} aria-hidden />
        </button>
        <div>
          <h2 title={newTask ? undefined : row?.title}>
            {newTask ? "New task" : row?.title}
          </h2>
          {newTask ? null : (
            <p title={row?.workingFolder || undefined}>
              <Folder size={12} aria-hidden />
              {row?.workingFolder
                ? folderName(row.workingFolder)
                : "Folder not found"}
            </p>
          )}
        </div>
        {!newTask && (canOpen || onAskLuca) ? (
          <div className="hws-menu-wrap" ref={menuRef}>
            <button
              className="hws-icon-button"
              type="button"
              aria-label="Session actions"
              aria-expanded={menu}
              onClick={() => setMenu(!menu)}
            >
              <MoreHorizontal size={18} aria-hidden />
            </button>
            {menu ? (
              <div className="hws-session-menu">
                {canOpen ? (
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(false);
                      openInApp();
                    }}
                  >
                    Open in {name}
                    <ArrowUpRight size={13} aria-hidden />
                  </button>
                ) : null}
                {onAskLuca ? (
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(false);
                      onAskLuca();
                    }}
                  >
                    Ask Luca <ArrowUpRight size={13} aria-hidden />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </header>
      <div className="hws-conversation">
        <section
          className="hws-transcript"
          aria-label={newTask ? "New task" : "Session messages"}
          aria-busy={transcript.loading || taskResult.loading}
          ref={scrollRef}
        >
          <div className="hws-column" ref={columnRef}>
            {newTask ? (
              shownSends.length ? null : (
                <h3 className="hws-new-task">
                  What would you like to work on?
                </h3>
              )
            ) : exactSession ? (
              transcript.value?.truncated ? (
                <p className="hws-transcript-origin">
                  Showing the latest part of this session.
                </p>
              ) : null
            ) : task && quietLine !== "record" ? (
              <p className="hws-transcript-origin">
                Only this task is shown, not the whole session.
              </p>
            ) : null}
            {!newTask &&
            transcript.loading &&
            !transcript.value &&
            exactSession ? (
              <p className="hws-inline-status" role="status">
                Reading this session…
              </p>
            ) : null}
            {keyedItems(
              messages,
              (message) => `${message.role}:${message.text}`,
            ).map(({ item: message, key }) => (
              <Turn
                key={key}
                own={message.role === "user"}
                label={message.role === "user" ? "You" : name}
                content={message.text}
              />
            ))}
            {exactSession &&
            transcript.value &&
            !transcript.value.messages.length ? (
              <p className="hws-inline-status">
                There are no messages to show.
              </p>
            ) : null}
            {!newTask && !exactSession && task ? (
              <Turn own label="You" content={task.summary} />
            ) : null}
            {!newTask &&
            taskResult.value?.result &&
            !transcript.value?.messages.length ? (
              <Turn
                own={false}
                label={name}
                content={taskResult.value.result}
              />
            ) : null}
            {!newTask && taskResult.error ? (
              <p className="hws-inline-status" role="alert">
                {taskResult.error}
              </p>
            ) : null}
            {!newTask && (task?.steps.length ?? 0) > 0 && !exactSession ? (
              <ol className="hws-task-steps">
                {keyedItems(task?.steps ?? [], (step) => step.label).map(
                  ({ item: step, key }) => (
                    <li key={key}>
                      <span>{step.state === "done" ? "✓" : "·"}</span>
                      {step.label}
                    </li>
                  ),
                )}
              </ol>
            ) : null}
            {shownSends.map((own, index) => (
              <Turn key={own.id} own label="You" content={own.text}>
                {/* Delivered is said once: under the newest message, and
                    not while the line below says the work is running. An
                    earlier one stays in place, unseen, so the message keeps
                    its state. */}
                <p
                  className="hws-own-status"
                  data-status={own.status}
                  hidden={
                    own.status === "delivered" &&
                    (index < shownSends.length - 1 || nativeRunning)
                  }
                  role={own.status === "failed" ? "alert" : "status"}
                >
                  {own.status === "sending"
                    ? "Sending…"
                    : own.status === "delivered"
                      ? "Delivered"
                      : "Not delivered"}
                  {own.status === "failed" ? (
                    <button
                      type="button"
                      onClick={() => tryAgain(own)}
                      disabled={sending}
                    >
                      Try again
                    </button>
                  ) : null}
                </p>
              </Turn>
            ))}
            {!newTask && transcript.error ? (
              // The app's own error is for engineers; the page says one line,
              // after whatever was read before, where the newest would be.
              <div className="hws-inline-status hws-inline-error" role="alert">
                Couldn’t read this session.
                <button
                  type="button"
                  onClick={onReadAgain}
                  disabled={transcript.loading}
                >
                  Try again
                </button>
              </div>
            ) : null}
            {taskPending.map((permission) => (
              <div className="hws-turn hws-approval" key={permission.pendingId}>
                <ManagedPermissionCard pending={permission} compact />
              </div>
            ))}
          </div>
        </section>
        <div className="hws-dock" ref={dockRef}>
          {/* The chat's own veil: the words fade as they pass under the box. */}
          <div
            aria-hidden="true"
            className={cn(
              "luca-conversation-veil-bottom absolute inset-x-0 bottom-0 -z-10 h-[calc(100%+3rem)]",
              shellFrame && "luca-scroll-edge",
            )}
          >
            {shellFrame ? SCROLL_EDGE_LAYERS : null}
          </div>
          <div className="hws-dock-column">
            {confirmation ? (
              <div className="hws-confirmation">
                <RuntimeTaskConfirmationCard
                  askedByYou
                  draft={confirmation}
                  onCancel={() => setConfirmation(null)}
                  onConfirm={confirmContinuation}
                  onConfirmed={() => setConfirmation(null)}
                />
              </div>
            ) : null}
            {taskLine ? (
              <div
                className="hws-work-line"
                data-state={needsYou ? "waiting" : undefined}
                role="status"
              >
                {!needsYou &&
                (task?.state === "active" || task?.state === "queued") ? (
                  <span className="hws-running" />
                ) : null}
                {taskLine}
                {canStopHarnessTask(task) ? (
                  <button type="button" onClick={onStop} disabled={sending}>
                    <Square size={10} aria-hidden />
                    Stop
                  </button>
                ) : null}
              </div>
            ) : nativeRunning ? (
              <div className="hws-work-line" role="status">
                <span className="hws-running" />
                Working in {name}
                {canOpen ? (
                  <button type="button" onClick={openInApp}>
                    Open
                    <ArrowUpRight size={12} aria-hidden />
                  </button>
                ) : null}
              </div>
            ) : null}
            {notice ? (
              <div className="hws-work-line hws-notice-line" role="status">
                {notice}
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => onNotice("")}
                >
                  <X size={12} aria-hidden />
                </button>
              </div>
            ) : null}
            {resumeShown ? (
              <div className="hws-resume">
                <div>
                  <h3>Pick up where you left off</h3>
                  <p>
                    Review the original folder and the permissions it had in{" "}
                    {name}. Continuing keeps both.
                  </p>
                </div>
                <button
                  className="hws-primary"
                  type="button"
                  onClick={reviewContinuation}
                  disabled={
                    !targetFresh ||
                    sending ||
                    !conversationId ||
                    !residentPubkey
                  }
                >
                  <Play size={13} aria-hidden />
                  Continue session
                </button>
              </div>
            ) : quietLine ? (
              <p className="hws-quiet-line" role="status">
                {quietLine === "unread" ? (
                  <>
                    Can’t reach {name}’s sessions right now.
                    <button
                      type="button"
                      onClick={onRefresh}
                      disabled={listReading}
                    >
                      Try again
                    </button>
                  </>
                ) : quietLine === "record" ? (
                  `This task is done. To keep going, open it in ${name}.`
                ) : (
                  // The app's own reason is free text written for engineers;
                  // the page says one plain line instead.
                  `You can’t send from here. Continue in ${name}.`
                )}
              </p>
            ) : null}
          </div>
          {boxShown ? (
            <div className="hws-composer" onKeyDownCapture={holdReturn}>
              <MessageComposer
                key={draftKey}
                channelId={conversationId}
                channelName={name}
                containerClassName="pointer-events-auto px-0"
                draftKey={draftKey}
                fixedAudiencePubkeys={fixedAudience}
                placeholder={`Message ${name}…`}
                disabled={newTask ? !canStart : !exactSession?.canSend}
                // Typing is never blocked by a moment (a list read, a stale
                // selection): only Send waits for it.
                sendHeld={folderMissing || (!newTask && !canSend)}
                isSending={sending}
                showTopBorder={false}
                textOnly
                toolbarPostAudioActions={folderChip}
                onCaptureSendContext={captureSend}
                onSend={send}
              />
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
