import "./followedTag.css";

import type { FollowedWords } from "../lib/followedWords";

/**
 * A session's state as the small tag after its name: the one drawing every
 * place uses (followedTag.css). `brief` drops the time, for a place that
 * already says when.
 */
export function FollowedTag({
  brief = false,
  className,
  testId,
  words,
}: {
  brief?: boolean;
  className?: string;
  testId?: string;
  words: Pick<FollowedWords, "alive" | "stage" | "tag" | "tone" | "word">;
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
      {brief ? words.word : words.tag}
    </span>
  );
}
