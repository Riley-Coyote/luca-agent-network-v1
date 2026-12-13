import { plural } from "../notebookWords";

/** What The mind gives the head's one line (WP-87a, Decided 3): the
 *  page's own count line once its picture is drawn, or the first line of the
 *  memory under the pointer. Held in the place's React state only. */
export type MindLine = {
  /** The page's count line ("3,191 memories awake · …"), once drawn. */
  counts: string | null;
  /** The first line of the memory under the pointer, if any. */
  named: string | null;
};

/**
 * The numbers of the head's line in The mind (WP-87a, Decided 3), once its
 * picture is drawn: the place's own count of what it can reach (so the head
 * and the rail agree), how many of those are awake when that differs, then
 * the rest of the page's own count line ("17,498 links · since August 6").
 */
export function mindNumbers(reach: number, counts: string): string {
  const [first = "", ...rest] = counts
    .split(" · ")
    .map((part) => part.trim())
    .filter(Boolean);
  const awake = /^([\d,]+) memor(?:y|ies) awake$/.exec(first);
  if (!awake) return counts;
  const n = Number(awake[1].replaceAll(",", ""));
  const memories = plural(reach, "memory", "memories");
  return [
    n === reach ? memories : `${memories}, ${awake[1]} awake`,
    ...rest,
  ].join(" · ");
}
