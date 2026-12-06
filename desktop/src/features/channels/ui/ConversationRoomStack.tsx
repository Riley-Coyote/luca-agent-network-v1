import * as React from "react";
import "@/shared/styles/globals/temporary-surfaces.css";
import "./workColumns.css";
import "./roomStackFold.css";

import {
  ROOM_STACK_EDGE_FADE,
  type RoomStackMode,
  roomStackFit,
  roomStackFolded,
  roomStackPeek,
  roomStackReach,
  roomStackScrollDelta,
  roomStackTooSmall,
  roomStackWhole,
} from "./conversationAgentActivityShelf";
import { InRoomStack, RoomStackNeedsSlot } from "./roomStackNeedsSlot";
import { useWorkColumns } from "./useWorkColumns";
import { needsYouCount } from "@/features/capabilities/lib/followedWords";
import { useAllRuntimeTasks } from "@/features/capabilities/useAllRuntimeTasks";
import { followedNeeds } from "@/features/notifications/lib/followedNotifications";

/** A form an ask opens under its row: a question's fields, a proposal's
 *  details (PlaceAskRow's panel). A permission's Details is not a form. A
 *  send's whole message, opened on its face, counts as one: its answers
 *  must stay in view under it (WP-80b, Decided 2). */
const FORM_SELECTOR =
  '.luca-ask-panel :is(.luca-ask-form, [data-testid="runtime-task-confirmation"]), .luca-ask-row [data-send-message-open]';

/** The rows in the stack's body, each one thing to read: an ask, the work
 *  line, a hand-off, a receipt, a notice, an opened run. */
const ROW_SELECTOR = [
  ".luca-room-stack__asks > .luca-ask",
  ".luca-activity-shelf__inner",
  ".luca-activity-shelf__handoff",
  ".luca-work-tray__run",
  '[data-testid="runtime-task-result-receipt"]',
  ".luca-task-notice",
].join(", ");

/** How many rows of current work the body holds: Luca's own task, each
 *  resident at work, each hand-off (each a `.luca-activity-item`), shown,
 *  outside the asks. */
const WORK_ITEM = ".luca-activity-item";
function workCountIn(body: HTMLElement): number {
  return [...body.querySelectorAll<HTMLElement>(WORK_ITEM)].filter(
    (item) =>
      item.offsetParent !== null &&
      !item.closest(".luca-room-stack__asks, .luca-room-stack__followed") &&
      !item.parentElement?.closest(WORK_ITEM),
  ).length;
}

/** A panel heading's count: " · 3" when it holds two or more, else nothing.
 *  The figures line up with the words (conversationAgentActivityShelf.css). */
function HeadingCount({ count, testId }: { count: number; testId?: string }) {
  return count > 1 ? (
    <span className="luca-room-stack__count" data-testid={testId}>
      {" "}
      · {count}
    </span>
  ) : null;
}

/** Where a row's first line of visible text ends, from the row's top; null
 *  when it has none. Text hidden for screen readers only (1px) is skipped. */
function firstLineBottom(row: HTMLElement, rowTop: number): number | null {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const line = range.getClientRects()[0];
    if (line && line.width > 1 && line.height > 1) return line.bottom - rowTop;
  }
  return null;
}

/** Where each shown row of the body sits: its top from the top of the body's
 *  content (so scrolling doesn't move it), its height and where its first
 *  line of text ends. A row inside another row counts as part of it. Numbers
 *  only; roomStackPeek decides. */
function bodyRows(
  body: HTMLElement,
): { top: number; height: number; firstLine: number | null }[] {
  const found = [...body.querySelectorAll<HTMLElement>(ROW_SELECTOR)].filter(
    (row) => row.offsetParent !== null,
  );
  const top = body.getBoundingClientRect().top - body.scrollTop;
  return found
    .filter(
      (row) => !found.some((other) => other !== row && other.contains(row)),
    )
    .map((row) => {
      const box = row.getBoundingClientRect();
      return {
        top: box.top - top,
        height: box.height,
        firstLine: firstLineBottom(row, box.top),
      };
    })
    .filter((row) => row.height > 0)
    .sort((left, right) => left.top - right.top);
}

/**
 * A room's asks and its current work, as one stack in the page between the
 * timeline and the message box (SHELL_BUILD.md WP-23). It lives in the
 * composer's overlay, so the timeline's measured padding ends above it and
 * the newest message stays in view as it comes, goes and grows.
 *
 * - Asks sit on the approved Ink sheet tucked behind the unchanged composer;
 *   the same authority-backed rows and actions still serve every page. One label,
 *   "Needs you" while it holds asks, "Current work" while it holds only work
 *   (shown only when the work rows are there; conversationAgentActivityShelf
 *   .css).
 * - At rest it takes at most 40% of the conversation and scrolls inside;
 *   where that can't hold one whole ask, or while one exchange is focused
 *   (`held`), it folds to one line: how many need you, the first ask's
 *   title, and Show. Shown again where 40% can't hold an ask, it takes just its label and that one ask.
 * - While a form is open it may take the whole height above the message box,
 *   and the form is brought into view.
 *
 * Shell frame only; with the flag off ChannelPane draws its cards as before.
 */
export function ConversationRoomStack({
  askCount,
  asks,
  children,
  held,
  onShow,
  resetKey,
}: {
  askCount: number;
  /** The ask rows (`li`s), in the order they were asked. */
  asks: React.ReactNode;
  /** The work rows: the activity strip and the finished-work receipt. */
  children: React.ReactNode;
  /** One exchange is focused: the asks hold to their one line. */
  held: boolean;
  /** The owner asked to see the held asks. */
  onShow: () => void;
  /** The conversation: a new one starts the stack at rest. */
  resetKey: string | null;
}) {
  const stackRef = React.useRef<HTMLElement>(null);
  const headRef = React.useRef<HTMLDivElement>(null);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const toggleRef = React.useRef<HTMLButtonElement>(null);
  const restoreToggle = React.useRef(false);
  const focusedControl = React.useRef<HTMLElement | null>(null);
  const bodyId = React.useId();
  const [firstTitle, setFirstTitle] = React.useState("");
  const [mode, setMode] = React.useState<RoomStackMode>("rest");
  const [modeFor, setModeFor] = React.useState(resetKey);
  if (modeFor !== resetKey) {
    setModeFor(resetKey);
    setMode("rest");
  }
  // `rest` is the plain rest height (what folding is decided by); `resting`
  // is the height the stack rests at (roomStackPeek).
  const [reach, setReach] = React.useState<{
    rest: number;
    resting: number;
    whole: number;
  } | null>(null);
  const [label, setLabel] = React.useState(0);
  const [firstAsk, setFirstAsk] = React.useState(0);
  const [workCount, setWorkCount] = React.useState(0);
  // This conversation's part of Needs you: its asks, and the followed
  // sessions that wait on the person (`followedNeeds`, the one set the Chats
  // badge and the rail's row count). Luca's own task asks only through an OK
  // or a question already among the asks.
  const tasks = useAllRuntimeTasks();
  const followedHere = React.useMemo(
    () =>
      followedNeeds(tasks).filter((need) => need.conversationId === resetKey)
        .length,
    [resetKey, tasks],
  );
  const needing = askCount + followedHere;
  // The followed sessions' rows are drawn by the strip into this section.
  const [followedSlot, setFollowedSlot] = React.useState<HTMLElement | null>(
    null,
  );
  const scrollbarRef = React.useRef<HTMLDivElement>(null);
  const edgesRef = React.useRef<() => void>(() => undefined);
  useWorkColumns(bodyRef, true);
  const [formOpen, setFormOpen] = React.useState(false);

  const tooSmall = reach
    ? roomStackTooSmall({ firstAsk, label, rest: reach.rest })
    : false;
  const folded = roomStackFolded({ askCount, held, mode, tooSmall });
  const whole = !folded && roomStackWhole({ formOpen });
  const fit = !folded && roomStackFit({ formOpen, mode, tooSmall });

  React.useLayoutEffect(() => {
    const stack = stackRef.current;
    const parent = stack?.parentElement;
    const section = stack?.closest<HTMLElement>(
      '[data-testid="channel-drop-zone"]',
    );
    if (!stack || !parent || !section) return;
    // An empty conversation holds the message box in its middle.
    const column = stack.closest("[data-first-message-column]");
    const measure = () => {
      const composer = section.querySelector<HTMLElement>(
        '[data-testid="message-composer"]',
      );
      const sectionBox = section.getBoundingClientRect();
      const stackBox = stack.getBoundingClientRect();
      // Presence marks or a reply context can sit above the input. Extend
      // only the sheet's empty foot through that gap, without moving either.
      stack.style.setProperty(
        "--luca-temporary-tuck",
        `${Math.max(18, (composer?.getBoundingClientRect().top ?? stackBox.bottom) - stackBox.bottom + 18)}px`,
      );
      const reach = roomStackReach({
        above: stackBox.top - parent.getBoundingClientRect().top,
        conversation:
          (composer?.getBoundingClientRect().top ?? sectionBox.bottom) -
          sectionBox.top,
        empty: Boolean(
          column?.matches(
            "[data-first-message], [data-first-message-draining]",
          ),
        ),
        stackBottom: stackBox.bottom - sectionBox.top,
      });
      // At rest, where the rows don't all fit, the stack ends at a row's
      // bottom or just under the first line of the row it cuts, never
      // through a line of text. Only at rest:
      // while a form is open the height is the plain reach, and folding is
      // always decided by the plain rest height, so the cut never feeds back
      // into what is shown.
      const body = bodyRef.current;
      const answering = Boolean(stack.querySelector(FORM_SELECTOR));
      const composerTop = composer?.getBoundingClientRect().top;
      const next = {
        ...reach,
        resting:
          body && body.offsetParent !== null && !answering
            ? roomStackPeek({
                label: body.getBoundingClientRect().top - stackBox.top,
                rest: reach.rest,
                rows: bodyRows(body),
                under:
                  composerTop === undefined ? 0 : stackBox.bottom - composerTop,
              })
            : reach.rest,
      };
      setReach((previous) =>
        previous &&
        previous.rest === next.rest &&
        previous.resting === next.resting &&
        previous.whole === next.whole
          ? previous
          : next,
      );
      const head = headRef.current;
      if (head && head.offsetParent !== null) setLabel(head.offsetHeight);
      // The first ask's own row, without a form it may have open: what the
      // rest height has to hold. Kept from its last measure while folded.
      const row = bodyRef.current?.querySelector<HTMLElement>(
        ".luca-room-stack__asks > .luca-ask > .luca-ask-row",
      );
      if (row && row.offsetParent !== null) setFirstAsk(row.offsetHeight);
      else if (askCount === 0) setFirstAsk(0);
      setFirstTitle(
        row?.querySelector(".luca-place-row-title")?.textContent ?? "",
      );
      setFormOpen(answering);
      if (body && body.offsetParent !== null) setWorkCount(workCountIn(body));
      edges();
    };
    // Where the body scrolls, its edge fades on the side with more to read,
    // so a row is never cut by a hard line. Written straight to the DOM: a
    // scroll never re-renders the stack.
    const edges = () => {
      const body = bodyRef.current;
      if (!body) return;
      const above = body.scrollTop > 1;
      const below = body.scrollTop + body.clientHeight < body.scrollHeight - 1;
      body.toggleAttribute("data-more-above", above);
      body.toggleAttribute("data-more-below", below);
      // While a form is open and the stack is cut, the cut also shows its
      // scrollbar, so it reads as a scroll edge (WP-80b, Decided 5).
      const bar = scrollbarRef.current;
      if (!bar) return;
      const cut =
        stack.hasAttribute("data-whole") &&
        body.offsetParent !== null &&
        (above || below);
      bar.hidden = !cut;
      if (!cut) return;
      const track = body.clientHeight;
      const thumb = Math.max(24, (track * track) / body.scrollHeight);
      const travel = body.scrollHeight - track;
      bar.style.height = `${thumb}px`;
      bar.style.top = `${
        body.offsetTop +
        (travel > 0 ? (body.scrollTop / travel) * (track - thumb) : 0)
      }px`;
    };
    edgesRef.current = edges;
    measure();
    const resize = new ResizeObserver(measure);
    for (const each of [section, stack, parent]) resize.observe(each);
    const composer = section.querySelector('[data-testid="message-composer"]');
    if (composer) resize.observe(composer);
    const composerPlane = composer?.closest("[data-luca-reading-plane]");
    if (composerPlane) resize.observe(composerPlane);
    const mutations = new MutationObserver(measure);
    mutations.observe(stack, {
      attributeFilter: ["data-handoff-tone"],
      childList: true,
      subtree: true,
    });
    // The first message carries the message box down from the middle. It
    // moves without changing size, which no size observer sees, so the
    // stack's room is measured again when it moves.
    const moved = new MutationObserver(measure);
    if (column)
      moved.observe(column, {
        attributeFilter: [
          "data-first-message",
          "data-first-message-draining",
          "data-first-message-leaving",
        ],
      });
    const overlay = stack.closest('[data-testid="channel-composer-overlay"]');
    const settled = (event: Event) => {
      if (event.target === overlay) measure();
    };
    overlay?.addEventListener("transitionend", settled);
    const body = bodyRef.current;
    body?.addEventListener("scroll", edges, { passive: true });
    return () => {
      resize.disconnect();
      mutations.disconnect();
      moved.disconnect();
      overlay?.removeEventListener("transitionend", settled);
      body?.removeEventListener("scroll", edges);
    };
  }, [askCount]);

  // The stack's whole height comes and goes with a form: the bar follows.
  React.useLayoutEffect(() => {
    void whole;
    void folded;
    edgesRef.current();
  }, [folded, whole]);

  // Opening a form brings it, with its ask, into view inside the stack.
  React.useEffect(() => {
    if (!formOpen || folded) return;
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current;
      const item = body
        ?.querySelector(FORM_SELECTOR)
        ?.closest<HTMLElement>(".luca-ask");
      if (!body || !item) return;
      body.scrollTop += roomStackScrollDelta(
        item.getBoundingClientRect(),
        body.getBoundingClientRect(),
      );
    });
    return () => window.cancelAnimationFrame(frame);
  }, [folded, formOpen]);

  React.useLayoutEffect(() => {
    if (restoreToggle.current) {
      restoreToggle.current = false;
      toggleRef.current?.focus({ preventScroll: true });
    }
  });

  // An answered ask disappears. Do not strand keyboard focus on the page,
  // or steal it if the owner already moved elsewhere while it was sending.
  React.useLayoutEffect(() => {
    const focused = focusedControl.current;
    if (!focused || focused.isConnected) return;
    focusedControl.current = null;
    if (document.activeElement !== document.body) return;
    const next =
      askCount > 0
        ? bodyRef.current?.querySelector<HTMLElement>(
            ".luca-ask button:not(:disabled), .luca-ask input:not(:disabled)",
          )
        : null;
    const composer = stackRef.current
      ?.closest('[data-testid="channel-drop-zone"]')
      ?.querySelector<HTMLElement>(
        '[data-testid="message-composer"] [contenteditable="true"]',
      );
    (folded ? toggleRef.current : (next ?? composer))?.focus({
      preventScroll: true,
    });
  }, [askCount, folded]);

  const show = () => {
    restoreToggle.current = true;
    setMode("shown");
    onShow();
  };

  return (
    <section
      aria-label={needing > 0 ? "Needs you" : "Current work"}
      className="luca-measure pointer-events-auto luca-room-stack"
      data-folded={folded ? "" : undefined}
      data-has-asks={askCount > 0 ? "" : undefined}
      data-fit={fit ? "" : undefined}
      data-testid="room-stack"
      data-whole={whole ? "" : undefined}
      ref={stackRef}
      onFocusCapture={(event) => {
        focusedControl.current = event.target;
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          folded ||
          askCount === 0
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        restoreToggle.current = true;
        setMode("hidden");
      }}
      style={
        reach
          ? ({
              "--luca-room-stack-fit": `${Math.min(reach.whole, label + firstAsk + ROOM_STACK_EDGE_FADE)}px`,
              "--luca-room-stack-rest": `${reach.resting}px`,
              "--luca-room-stack-whole": `${reach.whole}px`,
            } as React.CSSProperties)
          : undefined
      }
    >
      <div
        className="luca-room-stack__head"
        data-kind={needing > 0 ? "asks" : "work"}
        ref={headRef}
      >
        {folded ? (
          // What it is first: how many need you, then the first ask, then a
          // quiet Show. The whole line is the one button.
          <button
            aria-expanded={false}
            aria-controls={bodyId}
            aria-label={`${needsYouCount(needing)}${firstTitle ? `: ${firstTitle}` : ""}. Show`}
            className="luca-room-stack__fold"
            data-testid="pending-held"
            onClick={show}
            ref={toggleRef}
            type="button"
          >
            <span
              className="luca-room-stack__fold-count"
              data-testid="room-stack-fold-count"
            >
              {needsYouCount(needing)}
            </span>
            {firstTitle ? (
              <span className="luca-room-stack__fold-title">
                <span aria-hidden className="luca-room-stack__fold-dot">
                  ·
                </span>
                {firstTitle}
              </span>
            ) : null}
            <span className="luca-room-stack__fold-show">Show</span>
          </button>
        ) : (
          <>
            {/* The same set the folded line counts: the room's own asks,
                then the followed sessions that need you (WP-80b, 6). */}
            <h2 className="type-eyebrow">
              {needing > 0 ? "Needs you" : "Current work"}
              <HeadingCount
                count={needing > 0 ? needing : workCount}
                testId="room-stack-heading-count"
              />
            </h2>
            {askCount > 0 ? (
              <button
                aria-expanded
                aria-controls={bodyId}
                className="luca-room-stack__hide"
                data-testid="room-stack-hide"
                onClick={() => {
                  restoreToggle.current = true;
                  setMode("hidden");
                }}
                ref={toggleRef}
                type="button"
              >
                Hide
              </button>
            ) : null}
          </>
        )}
      </div>
      <div
        className="luca-room-stack__body"
        hidden={folded}
        id={bodyId}
        ref={bodyRef}
      >
        {askCount > 0 ? (
          <InRoomStack.Provider value>
            <ul className="luca-ask-list luca-room-stack__asks">{asks}</ul>
          </InRoomStack.Provider>
        ) : null}
        <div
          className="luca-room-stack__followed"
          data-testid="room-stack-followed"
          ref={setFollowedSlot}
        />
        {/* Shown only while work rows sit under what needs you
         * (conversationAgentActivityShelf.css). */}
        {needing > 0 ? (
          <h2 className="type-eyebrow luca-room-stack__subhead">
            Current work
            <HeadingCount count={workCount} />
          </h2>
        ) : null}
        <InRoomStack.Provider value>
          <RoomStackNeedsSlot.Provider value={followedSlot}>
            {children}
          </RoomStackNeedsSlot.Provider>
        </InRoomStack.Provider>
      </div>
      <div
        aria-hidden
        className="luca-room-stack__scrollbar"
        data-testid="room-stack-scrollbar"
        hidden
        ref={scrollbarRef}
      />
    </section>
  );
}
