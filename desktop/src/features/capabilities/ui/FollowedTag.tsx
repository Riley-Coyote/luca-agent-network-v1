import "./followedTag.css";

import type { FollowedWords } from "../lib/followedWords";

/**
 * A session's state as the small tag after its name: the one drawing every
 * place uses (followedTag.css). `form` picks the mapping's form: the whole
 * tag (default), its word without the time (`word`, for a place that already
 * says when), or the forms for a place under the app's own name (`short`,
 * `shortTag`), which leave out "in {app}".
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
    "alive" | "short" | "shortTag" | "stage" | "tag" | "tone" | "word"
  >;
}) {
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
      {words[form]}
    </span>
  );
}
