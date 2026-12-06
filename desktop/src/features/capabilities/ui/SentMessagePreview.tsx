import * as React from "react";
import "./sendFace.css";

/** How many lines the message shows before it asks to be opened. */
const SHOWN_LINES = 6;

/**
 * The message a send will deliver, under the session's name (WP-80): the
 * whole text in body type, up to six lines, then "Show all · {N} lines".
 * Never cut without saying so. An older host sends no message: then the
 * summary is said as what it is, the first line, never as the message.
 */
export function SentMessagePreview({
  message,
  summary,
}: {
  message?: string | null;
  summary: string;
}) {
  const textRef = React.useRef<HTMLParagraphElement>(null);
  const [lines, setLines] = React.useState(0);
  const [open, setOpen] = React.useState(false);

  React.useLayoutEffect(() => {
    const text = textRef.current;
    // The text is drawn only when there is a message to draw.
    if (message == null || !text) return;
    // Lines as drawn, wrapped ones included: the text's whole height over
    // its line's height, whether or not it is cut.
    const measure = () => {
      const line = Number.parseFloat(getComputedStyle(text).lineHeight);
      if (line > 0) setLines(Math.round(text.scrollHeight / line));
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(text);
    return () => resize.disconnect();
  }, [message]);

  if (message == null)
    return (
      <p className="line-clamp-2 text-sm text-ink">
        <span className="text-ink-muted">First line: </span>
        {summary}
      </p>
    );

  const long = lines > SHOWN_LINES;
  return (
    <div className="grid justify-items-start gap-1">
      <p
        className={`whitespace-pre-wrap break-words text-sm text-ink${long && !open ? " line-clamp-6" : ""}`}
        data-testid="runtime-task-message"
        ref={textRef}
      >
        {message}
      </p>
      {long ? (
        <button
          aria-expanded={open}
          className="rounded-sm text-xs text-ink-muted hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          data-testid="runtime-task-message-toggle"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          {open ? "Show less" : `Show all · ${lines} lines`}
        </button>
      ) : null}
    </div>
  );
}

/** How many lines a send's face shows before it asks to be opened. */
const FACE_LINES = 3;

/**
 * The message a send will deliver, on the approval's own face (WP-80b,
 * Decided 1 and 2): drawn as the conversation draws a quote (a 2px bar at
 * its left, no box) but in full ink, cut at three lines with an ellipsis and
 * "Show all · {N} lines" under it. Open, the whole message is drawn in place
 * (round 2): nothing inside the ask scrolls or clips it; the surface it sits
 * in scrolls as it does (the room's stack, with its own scrollbar and fade
 * when cut; Needs you and the Notebook as pages). Opening keeps the
 * message's first line in view, closing brings the face's top back. An older
 * host sends no message: its summary is said as the first line, never as
 * the message.
 */
export function SentMessageQuote({
  message,
  summary,
}: {
  message?: string | null;
  summary: string;
}) {
  const textRef = React.useRef<HTMLParagraphElement>(null);
  const [lines, setLines] = React.useState(0);
  const [open, setOpen] = React.useState(false);
  const toggled = React.useRef(false);

  React.useLayoutEffect(() => {
    const text = textRef.current;
    if (message == null || !text) return;
    // Lines as drawn, wrapped ones included, whether or not it is cut.
    const measure = () => {
      const line = Number.parseFloat(getComputedStyle(text).lineHeight);
      if (line > 0) setLines(Math.round(text.scrollHeight / line));
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(text);
    return () => resize.disconnect();
  }, [message]);

  // After the surface has taken its new height: opened, the message's first
  // line in view; closed, the face's top.
  React.useEffect(() => {
    const text = textRef.current;
    if (!toggled.current || !text) return;
    const frame = requestAnimationFrame(() => {
      const target = open ? text : (text.closest("li") ?? text);
      bringTopIntoView(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  if (message == null)
    return (
      <div className="luca-send-quote" data-testid="send-face-message">
        <p className="luca-send-quote__text">
          <span className="luca-send-quote__first">First line: </span>
          {summary}
        </p>
      </div>
    );

  const long = lines > FACE_LINES;
  return (
    <div className="luca-send-quote-block">
      <div
        className="luca-send-quote"
        data-send-message-open={long && open ? "" : undefined}
      >
        <p
          className="luca-send-quote__text"
          data-cut={long && !open ? "" : undefined}
          data-testid="send-face-message"
          ref={textRef}
        >
          {message}
        </p>
      </div>
      {long ? (
        <button
          aria-expanded={open}
          className="luca-ask-link luca-send-quote__toggle"
          data-testid="send-face-message-toggle"
          onClick={() => {
            toggled.current = true;
            setOpen((value) => !value);
          }}
          type="button"
        >
          {open ? "Show less" : `Show all · ${lines} lines`}
        </button>
      ) : null}
    </div>
  );
}

/** Scrolls the nearest scroller (the stack's body, else the page) just
 *  enough that `element`'s top edge shows, 8 inside the scroller's edge. */
function bringTopIntoView(element: HTMLElement) {
  let scroller: HTMLElement | null = element.parentElement;
  while (scroller) {
    const { overflowY } = getComputedStyle(scroller);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      scroller.scrollHeight > scroller.clientHeight + 1
    )
      break;
    scroller = scroller.parentElement;
  }
  const top = element.getBoundingClientRect().top;
  if (!scroller) {
    if (top < 0 || top > window.innerHeight - 40)
      window.scrollBy({ top: top - 8 });
    return;
  }
  const edge = scroller.getBoundingClientRect();
  if (top < edge.top + 8 || top > edge.bottom - 40)
    scroller.scrollTop += top - edge.top - 8;
}
