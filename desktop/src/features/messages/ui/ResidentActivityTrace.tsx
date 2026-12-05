import * as React from "react";
import { ShieldCheck, ShieldX } from "lucide-react";

import type {
  ActivityTrace,
  ActivityTraceEntry,
} from "@/features/messages/activity/activityTraceTypes";
import { activityPhrase } from "@/features/agents/lib/activityPhrase";
import { Shimmer } from "@/shared/ui/Shimmer";
import { SandpileActivityIndicator } from "@/shared/ui/SandpileActivityIndicator";
import { TurnContextReceipt } from "./TurnContextReceipt";

import "./ResidentActivityTrace.css";
import { WorkPlan } from "@/shared/ui/WorkPlan";
import { type WaitingKind, waitingLine } from "@/shared/lib/waitingOnYou";
import {
  activityTraceRanOut,
  companionControlReceiptText,
  isRanOutLine,
  NO_ANSWER_IN_TIME,
} from "../activity/activityTraceProjection";
import {
  managedElapsedReadout,
  readableActivityLabel,
  toolActivityPhrase,
} from "../lib/managedOperationalStatus";

/** Public activity presented inside the resident's existing message row. */
export type ResidentActivityTraceProps = {
  trace: ActivityTrace;
  residentName: string;
  privateConversation: boolean;
  /** The resident's reply text is already arriving on the row below. */
  streaming?: boolean;
  onStop?: () => void;
  stopping?: boolean;
  /** The enclosing MessageRow normally owns the identity header and mark. */
  showIdentity?: boolean;
  /** Preserve the enclosing row's profile popover when displaying its name. */
  identityNode?: React.ReactNode;
  /**
   * The desktop's own check says this Mac can't reach the model: the mark
   * rests and the phrase stops shimmering until a check or a frame says
   * otherwise (WP-73).
   */
  waitingOnModel?: boolean;
  /**
   * The sentence to say in place of the phrase, when this header is where the
   * row says it (no reply text yet). While waiting with no sentence here, the
   * row's tail line is saying it, so the header drops its phrase: one status
   * statement per row. It comes back when the wait clears.
   */
  modelUnreachableLabel?: string | null;
  /**
   * A card is open for the owner in this conversation (WP-82): the live
   * phrase is the waiting line every place says, and the mark rests.
   */
  waitingOnYou?: WaitingKind | null;
};

/** One replacement, in place: out for half of it, in for the other half. */
const PHRASE_SWAP_MS = 160;

function summaryLabel(
  trace: ActivityTrace,
  residentName: string,
  stepCount: number,
): string {
  const duration =
    trace.endedAt === null
      ? null
      : managedElapsedReadout(trace.endedAt - trace.startedAt, true);
  const steps = trace.plan?.steps.length
    ? `${trace.plan.steps.filter((step) => step.status === "completed").length} of ${trace.plan.steps.length} plan steps completed`
    : `${stepCount}${trace.truncated ? "+" : ""} ${stepCount === 1 && !trace.truncated ? "step" : "steps"}`;
  switch (trace.status) {
    case "cancelled":
      return `${residentName} stopped${duration ? ` after ${duration}` : ""} · ${steps}`;
    case "failed":
      // A question or an approval nobody answered in time ended it (WP-82):
      // the resident stopped waiting, its work did not fail.
      return activityTraceRanOut(trace)
        ? `${residentName} stopped waiting${duration ? ` after ${duration}` : ""} · ${steps}`
        : `${residentName}'s work failed${duration ? ` after ${duration}` : ""} · ${steps}`;
    case "interrupted":
      return `${residentName}'s work was interrupted${duration ? ` after ${duration}` : ""} · ${steps}`;
    default:
      return `${residentName} worked${duration ? ` for ${duration}` : ""} · ${steps}`;
  }
}

function entryText(
  entry: ActivityTraceEntry,
  privateConversation: boolean,
): string {
  // Never fall back to owner-visible text if a room projection is absent.
  const text = privateConversation ? entry.text : entry.roomText;
  return entry.kind === "activity" ? readableActivityLabel(text) : text;
}

type TraceTransition = Pick<
  ActivityTrace,
  "conversationId" | "residentPubkey" | "dispatchReceiptId" | "status"
>;

/** A restored terminal record has no transition to animate. */
export function shouldSettleActivityTrace(
  previous: TraceTransition | null,
  next: TraceTransition,
): boolean {
  return (
    previous !== null &&
    previous.conversationId === next.conversationId &&
    previous.residentPubkey === next.residentPubkey &&
    previous.dispatchReceiptId === next.dispatchReceiptId &&
    previous.status === "working" &&
    next.status !== "working"
  );
}

function useVisibleActivityClock(live: boolean) {
  const elementRef = React.useRef<HTMLDivElement>(null);
  const [inView, setInView] = React.useState(false);
  const [pageVisible, setPageVisible] = React.useState(false);
  const [reducedMotion, setReducedMotion] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());

  React.useEffect(() => {
    if (!live) return;
    const updateVisibility = () => {
      setPageVisible(document.visibilityState !== "hidden");
    };
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    const motionPreference = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    );
    const updateMotionPreference = () => {
      setReducedMotion(motionPreference.matches);
    };
    updateMotionPreference();
    motionPreference.addEventListener("change", updateMotionPreference);
    const element = elementRef.current;
    const observer =
      element && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(([entry]) => {
            setInView(entry?.isIntersecting ?? false);
          })
        : null;
    if (element && observer) observer.observe(element);
    else setInView(true);
    return () => {
      document.removeEventListener("visibilitychange", updateVisibility);
      motionPreference.removeEventListener("change", updateMotionPreference);
      observer?.disconnect();
    };
  }, [live]);

  const active = live && inView && pageVisible;
  React.useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [active]);

  return { animate: active && !reducedMotion, elementRef, now };
}

/**
 * The live activity indicator, approved line, public voice and settled trace.
 * The enclosing row suppresses its identity mark while this indicator is live.
 */
export function ResidentActivityTrace({
  trace,
  residentName,
  privateConversation,
  streaming = false,
  onStop,
  stopping = false,
  showIdentity = false,
  identityNode,
  waitingOnModel = false,
  modelUnreachableLabel = null,
  waitingOnYou = null,
}: ResidentActivityTraceProps) {
  const live = trace.status === "working";
  const {
    animate: clockAnimate,
    elementRef,
    now,
  } = useVisibleActivityClock(live);
  // Nothing is arriving while the model can't be reached, or while the turn
  // waits on the owner: no shimmer, no pour.
  const onYou = live ? waitingOnYou : null;
  const waiting = live && (waitingOnModel || onYou !== null);
  const animate = clockAnimate && !waiting;
  const {
    conversationId,
    residentPubkey,
    dispatchReceiptId,
    status: traceStatus,
  } = trace;
  const previousTrace = React.useRef<TraceTransition | null>(null);
  const [recordOpen, setRecordOpen] = React.useState(false);
  const [settlingReceipt, setSettlingReceipt] = React.useState<string | null>(
    null,
  );
  React.useLayoutEffect(() => {
    const next: TraceTransition = {
      conversationId,
      residentPubkey,
      dispatchReceiptId,
      status: traceStatus,
    };
    const previous = previousTrace.current;
    previousTrace.current = next;
    if (!shouldSettleActivityTrace(previous, next)) {
      setSettlingReceipt(null);
      return;
    }
    setSettlingReceipt(dispatchReceiptId);
    const timeout = window.setTimeout(() => {
      setSettlingReceipt((current) =>
        current === dispatchReceiptId ? null : current,
      );
    }, 320);
    return () => window.clearTimeout(timeout);
  }, [conversationId, residentPubkey, dispatchReceiptId, traceStatus]);
  const entries = React.useMemo(
    () =>
      trace.entries
        .filter(
          (entry) =>
            entry.kind === "activity" ||
            entry.kind === "narration" ||
            entry.kind === "permission",
        )
        .slice()
        // The host numbers a ran-out line with the last sequence it had
        // received, so it can tie the step before it: the line that ended
        // the turn is drawn last.
        .sort(
          (left, right) =>
            left.sequence - right.sequence ||
            Number(isRanOutLine(left)) - Number(isRanOutLine(right)),
        ),
    [trace.entries],
  );
  const activities = entries.filter((entry) => entry.kind === "activity");
  const latestActivity = activities.at(-1);
  const namedTool =
    privateConversation &&
    latestActivity &&
    (!streaming || latestActivity.status === "active")
      ? toolActivityPhrase(latestActivity.text)
      : null;
  // Riley, 2026-09-15: one plain phrase, and it changes as the step changes.
  // Not the runtime's thought header, not its narration, not its arguments.
  const phrase =
    (onYou ? waitingLine(onYou) : null) ??
    (waiting ? (modelUnreachableLabel ?? "") : null) ??
    namedTool ??
    activityPhrase({
      step: latestActivity
        ? {
            text: latestActivity.text,
            roomText: latestActivity.roomText,
            active: latestActivity.status === "active",
          }
        : null,
      streaming,
      privateConversation,
    });
  // Replaced in place, never two at once: the old phrase fades out, the new
  // one fades in behind it, and the row's height never moves.
  const [shownPhrase, setShownPhrase] = React.useState(phrase);
  const [swapping, setSwapping] = React.useState(false);
  React.useEffect(() => {
    if (phrase === shownPhrase) return;
    if (!animate) {
      setShownPhrase(phrase);
      setSwapping(false);
      return;
    }
    setSwapping(true);
    const timeout = window.setTimeout(() => {
      setShownPhrase(phrase);
      setSwapping(false);
    }, PHRASE_SWAP_MS / 2);
    return () => window.clearTimeout(timeout);
  }, [phrase, shownPhrase, animate]);
  const identity = showIdentity ? (
    <span
      className="resident-activity-name text-sm leading-none"
      data-activity-name
    >
      {identityNode ?? residentName}
    </span>
  ) : null;

  // Already rendered as a fixed host receipt by the timeline projection, not
  // a zero-duration model-work summary. The source-informed final stays fenced.
  if (companionControlReceiptText(trace)) return null;

  return (
    <div
      className="resident-activity-trace"
      data-activity-trace={trace.dispatchReceiptId}
      data-activity-state={trace.status}
      data-activity-animating={animate ? "true" : "false"}
      data-activity-waiting={onYou ? "you" : waiting ? "model" : undefined}
      data-activity-settling={
        !live && settlingReceipt === trace.dispatchReceiptId
          ? "true"
          : undefined
      }
      ref={elementRef}
    >
      <WorkPlan
        plan={live ? trace.plan : undefined}
        privateConversation={privateConversation}
      />
      {live ? (
        <div className="resident-activity-header">
          <span className="resident-activity-indicator" aria-hidden="true">
            <SandpileActivityIndicator
              active={!waiting}
              seed={`${residentPubkey}:activity`}
              size="100%"
            />
          </span>
          {identity}
          <div
            className="resident-activity-status text-base leading-normal"
            data-activity-status
            data-activity-phrase={swapping ? "swapping" : "settled"}
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {animate ? (
              <Shimmer className="resident-activity-shimmer">
                {shownPhrase}
              </Shimmer>
            ) : (
              <span
                className={
                  waiting && modelUnreachableLabel !== null
                    ? "resident-activity-status-text text-ink-muted"
                    : "resident-activity-status-text"
                }
              >
                {/* An empty phrase still holds its line, so the header does
                    not shift when the word steps aside. */}
                {shownPhrase || <span aria-hidden="true">{" "}</span>}
              </span>
            )}
          </div>
          <span className="resident-activity-controls">
            <span
              className="resident-activity-elapsed text-xs leading-none tabular-nums"
              data-activity-elapsed
              role="timer"
              aria-label={`Elapsed ${managedElapsedReadout(now - trace.startedAt, true)}`}
            >
              {managedElapsedReadout(now - trace.startedAt, true)}
            </span>
            <button
              className="resident-activity-stop text-xs leading-none"
              data-activity-stop
              type="button"
              onClick={onStop}
              disabled={stopping || !onStop}
              aria-label={`${stopping ? "Stopping" : "Stop"} ${residentName}`}
            >
              {stopping ? "Stopping" : "Stop"}
            </button>
          </span>
        </div>
      ) : (
        <>
          {showIdentity ? (
            <div className="resident-activity-header">{identity}</div>
          ) : null}
          <details
            className="resident-activity-disclosure"
            key={trace.dispatchReceiptId}
            onToggle={(event) => {
              if (event.target === event.currentTarget) {
                setRecordOpen(event.currentTarget.open);
              }
            }}
          >
            <summary
              className="resident-activity-summary text-xs"
              data-activity-trace-summary
            >
              {summaryLabel(trace, residentName, activities.length)}
            </summary>
            <WorkPlan
              plan={trace.plan}
              privateConversation={privateConversation}
            />
            <ol
              className="resident-activity-record"
              data-activity-trace-list
              aria-label={`${residentName}'s work record`}
            >
              {entries.map((entry) => {
                const text = entryText(entry, privateConversation);
                if (!text) return null;
                const permission = entry.kind === "permission";
                const declined = entry.status === "failed";
                // Nobody declined a card that ran out, so its line says
                // that and nothing more (WP-82).
                const ranOut = permission && text === NO_ANSWER_IN_TIME;
                const Mark = declined ? ShieldX : ShieldCheck;
                return (
                  <li
                    className="resident-activity-record-entry text-xs"
                    data-activity-kind={entry.kind}
                    key={entry.id}
                  >
                    {permission ? (
                      <Mark
                        aria-hidden="true"
                        className="resident-activity-record-mark"
                      />
                    ) : null}
                    {text}
                    {declined && !ranOut
                      ? permission
                        ? " · declined"
                        : " · failed"
                      : null}
                  </li>
                );
              })}
            </ol>
            {trace.truncated ? (
              <p className="resident-activity-record-note text-xs">
                Earlier activity is no longer retained in this record.
              </p>
            ) : null}
            {recordOpen && privateConversation ? (
              <TurnContextReceipt
                input={{ conversationId, residentPubkey, dispatchReceiptId }}
                privateConversation={privateConversation}
              />
            ) : null}
          </details>
        </>
      )}
    </div>
  );
}
