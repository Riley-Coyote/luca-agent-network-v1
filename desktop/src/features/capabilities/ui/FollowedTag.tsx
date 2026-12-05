import "./followedTag.css";

import type { FollowedWords } from "../lib/followedWords";

/**
 * A session's state as the small tag after its name: the one drawing every
 * place uses (followedTag.css). `form` picks the mapping's form: the whole
 * tag (default), its word without the time (`word`, for a place that already
 * says when), the one short word for a narrow place under the app's own name
 * (`short`), or the line under it (`shortTag`). An ending's time is drawn
 * after its word in the quieter ink.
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
  >;
}) {
  const said = words[form];
  const after = words.time ? ` · ${words.time}` : "";
  const timed = after !== "" && said.endsWith(after);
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
        {timed ? said.slice(0, -after.length) : said}
        {timed ? (
          <span className="luca-followed-tag__time">{after}</span>
        ) : null}
      </span>
    </span>
  );
}
