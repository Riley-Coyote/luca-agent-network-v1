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

/** Keys that scroll a page away from its newest line. */
function scrollsUp(event: KeyboardEvent): boolean {
  return (
    event.key === "PageUp" ||
    event.key === "ArrowUp" ||
    event.key === "Home" ||
    (event.key === " " && event.shiftKey)
  );
}

function typingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement)
  );
}

/**
 * The page opens at the newest message and follows it. Following is the
 * person's intent, so only the person changes it: it stops on their own
 * wheel, touch, scrolling key or scrollbar drag away from the newest, never on
 * a scroll the page made itself (the router restoring a remembered position
 * after a send, or the browser moving it when a retired bubble shortens the
 * page); while following, such a scroll is put back at the newest. It
 * starts again when they reach the newest, and always when they send. While
 * it is on, every change in the messages' height, the box's height or the
 * pane's size ends with the newest in view, clear of the box.
 *
 * The box sits over the messages, so the pane's bottom padding is the box's
 * height; it is set here, in the same step that follows, so the two never
 * disagree. Each session keeps its place while the page is open. Returns a way
 * to bring the newest into view (the person's own send does).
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
    let dragging = false;
    let touchY: number | null = null;
    let lastTop = scroller.scrollTop;
    const toNewest = () => {
      scroller.scrollTop = scroller.scrollHeight;
    };
    const remember = () => {
      if (placeKey)
        places.set(placeKey, {
          atNewest: following,
          scrollTop: scroller.scrollTop,
        });
    };
    const atNewest = () =>
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1;
    // Something changed size: the room under the box, then where to be.
    const settle = () => {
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
      lastTop = scroller.scrollTop;
      remember();
    };
    // The person moved away from the newest, by their own hand.
    const leave = () => {
      restoring = null;
      // Nothing above to move to: still at the newest, still following.
      if (scroller.scrollTop > 0) following = false;
      remember();
    };
    const onWheel = (event: WheelEvent) => {
      restoring = null;
      if (event.deltaY < 0) leave();
    };
    const onTouchStart = (event: TouchEvent) => {
      restoring = null;
      touchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y === undefined) return;
      // A finger moving down pulls older messages into view.
      if (touchY !== null && y > touchY) leave();
      touchY = y;
    };
    const onTouchEnd = () => {
      touchY = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (typingTarget(event.target) || !scrollsUp(event)) return;
      const target = event.target;
      if (
        target === document.body ||
        target === document.documentElement ||
        (target instanceof Node && scroller.contains(target))
      )
        leave();
    };
    // The scrollbar belongs to the pane itself, not to anything inside it.
    const onPointerDown = (event: PointerEvent) => {
      if (event.target === scroller) {
        restoring = null;
        dragging = true;
      }
    };
    const onPointerUp = () => {
      dragging = false;
    };
    const onScroll = () => {
      const top = scroller.scrollTop;
      if (atNewest()) following = true;
      else if (dragging && top < lastTop) following = false;
      // Moved, and not by the person (their input always comes first and
      // has already stopped following): the app's own scroll restoring, or
      // the browser after the page shortened. Back to the newest.
      else if (following && restoring === null) toNewest();
      lastTop = scroller.scrollTop;
      remember();
    };
    follow.current = () => {
      restoring = null;
      following = true;
      toNewest();
      lastTop = scroller.scrollTop;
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
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    document.addEventListener("keydown", onKey);
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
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
    if (!ownTarget) throw new Error("Nothing is selected to send to.");
    const own = onOwnSend({
      target: ownTarget,
      text: content,
      seen: ownTurnsSaying(transcript.value, content),
    });
    // Your own message always brings the pane to the newest.
    followNewest();
    try {
      if (!target)
        throw new Error("This target is not ready. Nothing was sent.");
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
        throw new Error(
          "This session is not ready for a message. Nothing was sent.",
        );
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
      summary: `Continue ${row?.title ?? "this session"}`,
      prompt: "Continue this session from where we left off.",
      operation: "continue_session",
      sourceId,
      sessionId: exactSession.sessionId,
      targetLabel: row?.title,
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
            <h2>{goneRow.title}</h2>
            <p>
              <Folder size={12} aria-hidden />
              {goneRow.workingFolder || "Working folder unavailable"}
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
          New task <Plus size={14} aria-hidden />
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
          <h2>{newTask ? "New task" : row?.title}</h2>
          {newTask ? null : (
            <p>
              <Folder size={12} aria-hidden />
              {row?.workingFolder || "Working folder unavailable"}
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
                A task’s record, not the whole session.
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
                No readable messages are available in this session.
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
            {shownSends.map((own) => (
              <Turn key={own.id} own label="You" content={own.text}>
                <p
                  className="hws-own-status"
                  data-status={own.status}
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
                  draft={confirmation}
                  onCancel={() => setConfirmation(null)}
                  onConfirm={confirmContinuation}
                  onConfirmed={() => setConfirmation(null)}
                />
              </div>
            ) : null}
            {taskLine ? (
              <div className="hws-work-line" role="status">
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
                Running in {name}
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
                  `A finished task’s record. Continue it in ${name}.`
                ) : (
                  // The app's own reason is free text written for engineers;
                  // the page says one plain line instead.
                  `Messages can’t be sent from here. Continue it in ${name}.`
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
