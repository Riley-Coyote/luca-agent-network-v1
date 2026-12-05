import * as React from "react";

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
