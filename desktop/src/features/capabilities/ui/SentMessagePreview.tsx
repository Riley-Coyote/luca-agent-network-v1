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
 * "Show all · {N} lines" under it. Open, it reads whole in a region of at
 * most ten lines that scrolls by itself, so the face's answers never leave
 * view. An older host sends no message: its summary is said as the first
 * line, never as the message.
 */
export function SentMessageQuote({
  message,
  summary,
}: {
  message?: string | null;
  summary: string;
}) {
  const textRef = React.useRef<HTMLParagraphElement>(null);
  const regionRef = React.useRef<HTMLElement>(null);
  const [lines, setLines] = React.useState(0);
  const [open, setOpen] = React.useState(false);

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

  // Open, the region fades on the side with more to read.
  React.useLayoutEffect(() => {
    const region = regionRef.current;
    if (!open || !region) return;
    const edges = () => {
      region.toggleAttribute("data-more-above", region.scrollTop > 1);
      region.toggleAttribute(
        "data-more-below",
        region.scrollTop + region.clientHeight < region.scrollHeight - 1,
      );
    };
    edges();
    region.addEventListener("scroll", edges, { passive: true });
    const resize = new ResizeObserver(edges);
    resize.observe(region);
    return () => {
      region.removeEventListener("scroll", edges);
      resize.disconnect();
    };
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
  const text = (
    <p
      className="luca-send-quote__text"
      data-cut={long && !open ? "" : undefined}
      data-testid="send-face-message"
      ref={textRef}
    >
      {message}
    </p>
  );
  return (
    <div className="luca-send-quote-block">
      {open ? (
        // A labelled section is a region: it scrolls by itself, so a
        // keyboard can reach it.
        <section
          aria-label="Message to send"
          className="luca-send-quote luca-send-quote--open"
          data-send-message-open=""
          data-testid="send-face-message-region"
          ref={regionRef}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls by itself must be keyboard reachable
          tabIndex={0}
        >
          {text}
        </section>
      ) : (
        <div className="luca-send-quote">{text}</div>
      )}
      {long ? (
        <button
          aria-expanded={open}
          className="luca-ask-link luca-send-quote__toggle"
          data-testid="send-face-message-toggle"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          {open ? "Show less" : `Show all · ${lines} lines`}
        </button>
      ) : null}
    </div>
  );
}
