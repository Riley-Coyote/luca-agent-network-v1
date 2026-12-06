import "./followedTag.css";

import { type FollowedWords, wantsALook } from "../lib/followedWords";

/**
 * A session's state as the small tag after its name: the one drawing every
 * place uses (followedTag.css). `form` picks the mapping's form: the whole
 * tag (default), its word without the time (`word`, for a place that already
 * says when), the one short word for a narrow place under the app's own name
 * (`short`), or the line under it (`shortTag`). An ending's time is drawn
 * after its word in the quieter ink; where an ask is answered ("in Claude
 * Code") is drawn after the ask at the regular weight.
 */
export function FollowedTag({
  className,
  form = "tag",
  testId,
  words,
}: {
  className?: string;
  form?: "tag" | "word" | "short" | "shortTag";
  testId?: string;
  words: Pick<
    FollowedWords,
    "alive" | "short" | "shortTag" | "stage" | "tag" | "time" | "tone" | "word"
  > & { where?: string };
}) {
  const said = words[form];
  const after = words.time ? ` · ${words.time}` : "";
  const timed = after !== "" && said.endsWith(after);
  // "in Claude Code" after an ask is where, not the ask: regular weight.
  const where = words.where ?? "";
  const placed = !timed && where !== "" && said.endsWith(where);
  const lead = timed
    ? said.slice(0, -after.length)
    : placed
      ? said.slice(0, -where.length)
      : said;
  return (
    <span
      className={
        className ? `luca-followed-tag ${className}` : "luca-followed-tag"
      }
      data-alive={words.alive ? "" : undefined}
      data-followed-stage={words.stage}
      data-followed-tone={words.tone}
      data-testid={testId}
      data-tone={words.tone}
    >
      <span className="luca-followed-tag__text">
        {placed ? (
          <span className="luca-followed-tag__said">{lead}</span>
        ) : (
          lead
        )}
        {placed ? (
          <span className="luca-followed-tag__where">{where}</span>
        ) : null}
        {timed ? (
          <span className="luca-followed-tag__time">{after}</span>
        ) : null}
      </span>
      {/* What the ring (or the filled dot) says, said to a screen reader
          too: the mark alone is silent (WP-80b round 2). */}
      {wantsALook(words) ? (
        <span className="sr-only">, needs a look</span>
      ) : null}
    </span>
  );
}
