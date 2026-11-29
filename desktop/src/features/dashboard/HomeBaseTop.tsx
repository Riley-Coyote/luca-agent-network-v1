import * as React from "react";

import {
  HOME_BASE_NOW_LIMIT,
  HOME_BASE_NOW_LONG,
  homeBaseNowText,
} from "./homeBaseModel";
import type { useCompanionHome } from "./useCompanionHome";

const NAME = "What you’re doing now";
const QUESTION = "What are you working on?";

/**
 * Where Now is kept: on this Mac only, for this profile, under the scope Home's
 * Customize keeps its choices by. Null until that scope is known, so nothing
 * is ever kept under half of it.
 */
export function homeBaseNowKey(
  companion: ReturnType<typeof useCompanionHome>,
): string | null {
  return companion.identity && !companion.isLoading
    ? `polyphonic-home-now-v1:${companion.scope}`
    : null;
}

function readNow(key: string | null): string {
  if (!key) return "";
  try {
    return homeBaseNowText(localStorage.getItem(key) ?? "");
  } catch {
    return "";
  }
}

/** Now, as this Mac keeps it: read at once, so the page never shows the
 *  question first; kept or cleared here and sent nowhere. */
function useHomeBaseNow(key: string | null) {
  const stored = React.useMemo(() => readNow(key), [key]);
  const [kept, setKept] = React.useState<{ key: string; text: string } | null>(
    null,
  );
  const keep = React.useCallback(
    (value: string) => {
      if (!key) return;
      const text = homeBaseNowText(value);
      setKept({ key, text });
      try {
        if (text) localStorage.setItem(key, text);
        else localStorage.removeItem(key);
      } catch {
        /* Kept for this view only; nothing else ever holds it. */
      }
    },
    [key],
  );
  return { keep, text: kept?.key === key ? kept.text : stored };
}

type Origin = "headline" | "change";

/**
 * The top of Home as the home base (WP-67): the day; the small label `NOW`;
 * the person's own Now as the headline, the largest type on the page; and the
 * standfirst under it. Now is one line the person types, kept on this Mac for
 * this profile. Clicking it or `Change` turns it into a field with the same
 * type in the same place: Enter keeps it, Escape leaves it as it was, an
 * empty field clears it, and leaving the field keeps what it holds.
 */
export function HomeBaseTop({
  day,
  nowKey,
  room,
  standfirst,
}: {
  day: React.ReactNode;
  nowKey: string | null;
  /** The longest the standfirst can say: its line keeps that much room from
   *  the first paint, so nothing moves when its words arrive (WP-68). The
   *  standfirst is then one element. */
  room?: string;
  standfirst: React.ReactNode;
}) {
  const now = useHomeBaseNow(nowKey);
  const [editing, setEditing] = React.useState<Origin | null>(null);
  const [draft, setDraft] = React.useState("");
  const headline = React.useRef<HTMLButtonElement>(null);
  const change = React.useRef<HTMLButtonElement>(null);
  const field = React.useRef<HTMLTextAreaElement>(null);
  // One end per edit: Enter or Escape, then the blur of the field leaving.
  const ended = React.useRef(false);
  const returnTo = React.useRef<Origin | null>(null);

  const begin = (origin: Origin) => {
    if (!nowKey) return;
    ended.current = false;
    setDraft(now.text);
    setEditing(origin);
  };
  const end = (keep: boolean, refocus: boolean) => {
    if (ended.current) return;
    ended.current = true;
    if (keep) now.keep(draft);
    returnTo.current = refocus ? editing : null;
    setEditing(null);
  };

  // While it is a field it is as tall as its lines, to the fraction the
  // headline is, so nothing under it moves: after every render, as the words
  // or their size change.
  React.useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    const leading = Number.parseFloat(getComputedStyle(el).lineHeight);
    el.style.height = "0px";
    const lines = Math.max(1, Math.round(el.scrollHeight / leading));
    el.style.height = `${lines * leading}px`;
  });
  // It takes the headline's place with the caret after the last word.
  React.useLayoutEffect(() => {
    const el = field.current;
    if (!editing || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);
  // Kept or left by the keyboard: back to what began the edit.
  React.useEffect(() => {
    if (editing || !returnTo.current) return;
    (returnTo.current === "change" ? change : headline).current?.focus();
    returnTo.current = null;
  }, [editing]);

  const words = editing ? draft : now.text;
  return (
    <header className="pf-home-base-head">
      {/* Home's own date line (dashboard.css), in the faint ink. */}
      <p className="pf-home-eyebrow pf-home-base-day">{day}</p>
      {/* The button's name says it; an empty Now keeps the label's line. */}
      <p
        aria-hidden
        className="pf-home-base-now-label type-eyebrow"
        data-empty={now.text ? undefined : ""}
      >
        Now
      </p>
      <div
        className="pf-home-base-headline"
        data-editing={editing ? "" : undefined}
        data-long={words.length > HOME_BASE_NOW_LONG ? "" : undefined}
      >
        {editing ? (
          <textarea
            aria-label={NAME}
            className="pf-home-base-now"
            maxLength={HOME_BASE_NOW_LIMIT}
            onBlur={() => end(true, false)}
            onChange={(event) =>
              setDraft(event.target.value.replace(/[\r\n]+/g, " "))
            }
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                end(true, true);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                end(false, true);
              }
            }}
            placeholder={QUESTION}
            ref={field}
            rows={1}
            value={draft}
          />
        ) : (
          <h1>
            <button
              aria-label={now.text ? `${NAME}: ${now.text}` : NAME}
              className="pf-home-base-now"
              data-empty={now.text ? undefined : ""}
              onClick={() => begin("headline")}
              ref={headline}
              type="button"
            >
              <span>{now.text || QUESTION}</span>
            </button>
          </h1>
        )}
        <button
          aria-label="Change what you’re doing now"
          className="pf-home-base-quiet"
          onClick={() => begin("change")}
          ref={change}
          type="button"
        >
          Change
        </button>
      </div>
      <p className="pf-home-base-read" data-room={room}>
        {standfirst}
      </p>
    </header>
  );
}
